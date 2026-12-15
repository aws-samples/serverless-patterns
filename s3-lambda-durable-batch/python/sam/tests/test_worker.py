# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Tests for the worker and the stand-in transform, against moto S3."""

import functools
import gzip
import hashlib
import io
import json
import random
from types import SimpleNamespace

import pytest
from boto3.s3.transfer import TransferConfig
from botocore.exceptions import ReadTimeoutError

import batch_lib as lib
import transform
import worker
from conftest import BUCKET, put_inputs

MIB = 1024 * 1024
OUT_KEY = "runs/r1/output/input/a.txt"


def file_for(s3, key):
    head = s3.head_object(Bucket=BUCKET, Key=key)
    return {"key": key, "size": head["ContentLength"], "etag": head["ETag"].strip('"')}


def run(s3, data=b"hello world", name="a.txt"):
    (key,) = put_inputs(s3, {name: data})
    return file_for(s3, key)


def open_uploads(s3):
    return s3.list_multipart_uploads(Bucket=BUCKET).get("Uploads", [])


def test_small_file_is_gzipped_with_metadata_and_one_put(s3):
    file = run(s3)
    result = worker.process_file("r1", file)

    assert result["status"] == "succeeded", result["error"]
    out = s3.get_object(Bucket=BUCKET, Key=OUT_KEY)
    body = out["Body"].read()
    assert gzip.decompress(body) == b"hello world"
    assert "-" not in out["ETag"]  # a multipart ETag ends with -<number of parts>
    assert result["output_sha256"] == hashlib.sha256(body).hexdigest()
    assert out["Metadata"] == {
        "source-etag": file["etag"],
        "sha256": result["output_sha256"],
    }


def test_large_output_is_uploaded_in_parts_through_a_temp_file(s3, monkeypatch):
    # S3 parts are at least 5 MiB, so lower boto3's 8 MiB threshold instead of a big file.
    small = TransferConfig(multipart_threshold=5 * MIB, multipart_chunksize=5 * MIB)
    monkeypatch.setattr(
        worker.s3,
        "upload_fileobj",
        functools.partial(worker.s3.upload_fileobj, Config=small),
    )
    monkeypatch.setattr(worker, "SPOOL_BYTES", 1024)  # spill to /tmp at once
    data = random.Random(1).randbytes(11 * MIB)
    result = worker.process_file("r1", run(s3, data))

    assert result["status"] == "succeeded", result["error"]
    out = s3.get_object(Bucket=BUCKET, Key=OUT_KEY)
    body = out["Body"].read()
    assert out["ETag"].strip('"').endswith("-3")
    assert gzip.decompress(body) == data
    assert out["Metadata"]["sha256"] == hashlib.sha256(body).hexdigest()
    assert open_uploads(s3) == []


def test_a_failed_upload_leaves_no_output_and_no_open_upload(s3, monkeypatch):
    small = TransferConfig(multipart_threshold=5 * MIB, multipart_chunksize=5 * MIB)
    monkeypatch.setattr(
        worker.s3,
        "upload_fileobj",
        functools.partial(worker.s3.upload_fileobj, Config=small),
    )

    def broken(**kwargs):
        raise OSError("connection reset")

    monkeypatch.setattr(worker.s3, "upload_part", broken)
    result = worker.process_file("r1", run(s3, random.Random(1).randbytes(11 * MIB)))

    assert result["status"] == "failed" and "connection reset" in result["error"]
    assert open_uploads(s3) == []  # boto3 aborted the multipart upload
    assert "Contents" not in s3.list_objects_v2(Bucket=BUCKET, Prefix="runs/r1/output/")


def test_second_pass_skips_a_finished_output(s3, monkeypatch):
    file = run(s3)
    first = worker.process_file("r1", file)
    monkeypatch.setattr(worker.s3, "upload_fileobj", None)  # a skip must not upload

    second = worker.process_file("r1", file)
    assert second["status"] == "skipped"
    assert second["output_sha256"] == first["output_sha256"]
    assert second["output_key"] == OUT_KEY


def test_output_made_from_another_version_of_the_input_is_rewritten(s3):
    file = run(s3)
    s3.put_object(
        Bucket=BUCKET, Key=OUT_KEY, Body=b"old", Metadata={"source-etag": "old"}
    )
    assert worker.process_file("r1", file)["status"] == "succeeded"
    assert (
        gzip.decompress(s3.get_object(Bucket=BUCKET, Key=OUT_KEY)["Body"].read())
        == b"hello world"
    )


def test_bad_record_is_quarantined_with_an_error_file(s3):
    result = worker.process_file("r1", run(s3, b"BAD data", "bad.txt"))

    assert result["status"] == "quarantined" and "ValueError" in result["error"]
    assert result["output_key"] is None
    key = "runs/r1/quarantine/input/bad.txt"
    assert s3.get_object(Bucket=BUCKET, Key=key)["Body"].read() == b"BAD data"
    sidecar = json.loads(
        s3.get_object(Bucket=BUCKET, Key=key + ".error.json")["Body"].read()
    )
    assert "ValueError" in sidecar["error"]
    assert "Contents" not in s3.list_objects_v2(Bucket=BUCKET, Prefix="runs/r1/output/")


@pytest.mark.parametrize(
    "error, status",
    [
        (ValueError("bad row"), "quarantined"),
        (OSError("No space left on device"), "failed"),
        (ReadTimeoutError(endpoint_url="https://s3"), "failed"),
    ],
)
def test_transform_errors_are_a_bad_record_only_when_they_are_not_storage_errors(
    s3, monkeypatch, error, status
):
    def broken(source, sink):
        raise error

    monkeypatch.setattr(worker, "transform_stream", broken)
    assert worker.process_file("r1", run(s3))["status"] == status


def test_input_changed_after_planning_is_failed(s3):
    file = run(s3, b"v1")
    s3.put_object(Bucket=BUCKET, Key=file["key"], Body=b"v2 changed")
    assert worker.process_file("r1", file)["status"] == "failed"


def test_missing_input_is_failed_not_an_exception(s3):
    result = worker.process_file("r1", {"key": "input/gone", "size": 3, "etag": "abc"})
    assert result["status"] == "failed"


def test_handler_returns_counts_and_writes_the_part_file(s3):
    keys = put_inputs(s3, {"a.txt": b"one", "b.txt": b"BAD two", "c.txt": b"three"})
    plan = {"files": [file_for(s3, k) for k in keys]}
    lib.write_json(s3, BUCKET, "runs/r1/plan/part-0003.json", plan)

    result = worker.lambda_handler(
        {"run_id": "r1", "partition_id": "part-0003"},
        SimpleNamespace(function_version="7"),
    )

    assert result == {
        "counts": {"succeeded": 2, "quarantined": 1},
        "part_key": "runs/r1/parts/part-0003.json",
    }
    part = lib.read_json(s3, BUCKET, result["part_key"])
    assert part["function_version"] == "7"
    assert [f["status"] for f in part["files"]] == [
        "succeeded",
        "quarantined",
        "succeeded",
    ]


@pytest.mark.parametrize(
    "event",
    [
        {"run_id": "bad id", "partition_id": "part-0001"},
        {"run_id": "r1", "partition_id": "../x"},
    ],
)
def test_handler_rejects_bad_ids(event):
    with pytest.raises(ValueError):
        worker.lambda_handler(event, None)


# --- the stand-in transform ----------------------------------------------------


class Source(io.BytesIO):
    """Returns at most `step` bytes per read, like a network stream."""

    def __init__(self, data, step):
        super().__init__(data)
        self.step = step

    def read(self, size=-1):
        return super().read(
            self.step if size is None or size < 0 else min(size, self.step)
        )


@pytest.mark.parametrize(
    "data", [b"", b"a", b"line\n" * 9000, random.Random(7).randbytes(3 * MIB)]
)
@pytest.mark.parametrize("step", [1000, MIB, 4 * MIB])
def test_streaming_gzip_equals_gzip_of_the_whole_input(data, step):
    sink = io.BytesIO()
    transform.transform_stream(Source(data, step), sink)
    assert sink.getvalue() == gzip.compress(data, compresslevel=9, mtime=0)


def test_transform_rejects_the_bad_marker_only_at_the_start():
    with pytest.raises(ValueError, match="bad-record marker"):
        transform.transform_stream(io.BytesIO(b"BAD row"), io.BytesIO())
    sink = io.BytesIO()
    transform.transform_stream(io.BytesIO(b"ok BAD"), sink)
    assert gzip.decompress(sink.getvalue()) == b"ok BAD"


def test_from_bytes_moves_a_bytes_function_over():
    sink = io.BytesIO()
    transform.from_bytes(lambda data: data.upper())(io.BytesIO(b"abc"), sink)
    assert sink.getvalue() == b"ABC"
