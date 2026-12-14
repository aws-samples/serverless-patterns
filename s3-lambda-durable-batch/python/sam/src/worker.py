# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Worker: a plain Lambda function that processes one partition of files.

Each file is streamed from S3 through transform_stream() into a temporary file
that stays in memory up to 8 MiB and then spills to /tmp, so memory use does not
depend on file size. boto3 then uploads it, in parts when it is large.
"""

import hashlib
import os
import tempfile
from collections import Counter

import boto3
from botocore.exceptions import BotoCoreError, ClientError

import batch_lib as lib
from transform import transform_stream

BUCKET_NAME = os.environ["BUCKET_NAME"]
SPOOL_BYTES = 8 * 1024 * 1024

s3 = boto3.client("s3")


def _stored_sha256(out_key: str, source_etag: str):
    """SHA-256 of an existing output made from this input, else None.

    S3 shows an object only after its upload completes, so an existing output is
    whole. A missing key gives 403 instead of 404 when the role cannot list the
    bucket ([HeadObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html)),
    so both mean "not there".
    """
    try:
        metadata = s3.head_object(Bucket=BUCKET_NAME, Key=out_key)["Metadata"]
    except ClientError as err:
        if err.response["Error"]["Code"] in ("404", "403"):
            return None
        raise
    return (
        metadata.get("sha256") if metadata.get("source-etag") == source_etag else None
    )


def _quarantine(run_id: str, file: dict, error: Exception) -> None:
    """Copy a bad input to the quarantine prefix, with an error file beside it."""
    key = lib.run_key(run_id, "quarantine", file["key"])
    # CopyObject handles up to 5 GB, so a bigger bad file is recorded as failed.
    s3.copy_object(
        Bucket=BUCKET_NAME,
        Key=key,
        CopySource={"Bucket": BUCKET_NAME, "Key": file["key"]},
    )
    document = {"key": file["key"], "etag": file["etag"], "error": repr(error)[:1000]}
    lib.write_json(s3, BUCKET_NAME, f"{key}.error.json", document)


def process_file(run_id: str, file: dict) -> dict:
    """Process one file and return its manifest entry. Never raises."""
    out_key = lib.run_key(run_id, "output", file["key"])
    try:
        if sha256 := _stored_sha256(out_key, file["etag"]):
            return lib.entry(file, "skipped", out_key, sha256)
        # IfMatch fails the read if the file changed after planning.
        body = s3.get_object(
            Bucket=BUCKET_NAME, Key=file["key"], IfMatch=f'"{file["etag"]}"'
        )["Body"]
        with body, tempfile.SpooledTemporaryFile(max_size=SPOOL_BYTES) as out:
            try:
                transform_stream(body, out)
            except (BotoCoreError, ClientError, OSError):
                raise  # S3 or disk trouble, not a bad record
            # Anything else the transform raises is a bad record.
            except Exception as err:
                _quarantine(run_id, file, err)
                error = f"{type(err).__name__}: {err}"[: lib.MAX_ERROR_CHARS]
                return lib.entry(file, "quarantined", error=error)
            out.seek(0)
            sha256 = hashlib.file_digest(out, "sha256").hexdigest()
            out.seek(0)
            # Multipart above 8 MiB. If it fails, boto3 aborts the upload itself.
            s3.upload_fileobj(
                out,
                BUCKET_NAME,
                out_key,
                ExtraArgs={
                    "Metadata": {"source-etag": file["etag"], "sha256": sha256},
                    "ChecksumAlgorithm": "CRC32",
                },
            )
        return lib.entry(file, "succeeded", out_key, sha256)
    # The manifest records the failure and the run goes on.
    except Exception as err:
        error = f"{type(err).__name__}: {err}"[: lib.MAX_ERROR_CHARS]
        return lib.entry(file, "failed", error=error)


def lambda_handler(event: dict, context) -> dict:
    run_id = lib.validate_run_id(event.get("run_id"))
    partition_id = lib.validate_partition_id(event.get("partition_id"))
    started_at = lib.utc_now()
    plan = lib.read_json(
        s3, BUCKET_NAME, lib.run_key(run_id, "plan", f"{partition_id}.json")
    )
    files = [process_file(run_id, file) for file in plan["files"]]
    key = lib.run_key(run_id, "parts", f"{partition_id}.json")
    lib.write_json(
        s3,
        BUCKET_NAME,
        key,
        {
            "function_version": context.function_version,
            "started_at": started_at,
            "finished_at": lib.utc_now(),
            "files": files,
        },
    )
    # The result goes through a durable operation, so keep it small.
    return {"counts": dict(Counter(f["status"] for f in files)), "part_key": key}
