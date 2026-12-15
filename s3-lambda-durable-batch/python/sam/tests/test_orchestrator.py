# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Run the whole orchestrator in the local durable test runner.

The worker is a stub registered under the name in WORKER_FUNCTION_ARN. It fails on
request and otherwise runs the real worker code against moto S3.
"""

import json
import re
from collections import Counter
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from aws_durable_execution_sdk_python.execution import InvocationStatus
from aws_durable_execution_sdk_python_testing.runner import DurableFunctionTestRunner

import batch_lib as lib
import orchestrator
import worker
from conftest import BUCKET, WORKER_NAME, put_inputs

ALWAYS = 10**6
NAME_PATTERN = re.compile(r"^(plan|partitions|merge|part-\d{4}(-retry-wait|-retry)?)$")


class StubWorker:
    """failures = {partition_id: number of calls that raise before one succeeds}."""

    def __init__(self, failures=None):
        self.failures, self.calls = failures or {}, Counter()

    def __call__(self, event, context):
        partition_id = event["partition_id"]
        self.calls[partition_id] += 1
        if self.calls[partition_id] <= self.failures.get(partition_id, 0):
            raise RuntimeError(f"simulated failure in {partition_id}")
        return worker.lambda_handler(event, SimpleNamespace(function_version="7"))


def start_run(stub, **event):
    event = {"input_prefix": "input/", "max_files_per_partition": 50, **event}
    with DurableFunctionTestRunner(
        handler=orchestrator.lambda_handler, region="us-east-1"
    ) as runner:
        runner.register_function(WORKER_NAME, stub)
        return runner.run(input=json.dumps(event), execution_timeout=120)


def operation_names(operations):
    names = []
    for op in operations:
        names.append(op.name)
        names.extend(operation_names(getattr(op, "child_operations", [])))
    return names


def manifest_of(s3, run_id):
    return lib.read_json(s3, BUCKET, f"runs/{run_id}/manifest.json")


@pytest.fixture
def inputs(s3):
    """120 files, 5 of them bad: with 50 files per partition that is 3 partitions."""
    files = {f"f{i:03d}.txt": f"record {i}".encode() for i in range(115)}
    files.update({f"bad{i}.txt": b"BAD record" for i in range(5)})
    put_inputs(s3, files)


def test_all_partitions_succeed(s3, inputs):
    stub = StubWorker()
    result = start_run(stub, run_id="r1")

    assert result.status is InvocationStatus.SUCCEEDED
    assert json.loads(result.result)["manifest_key"] == "runs/r1/manifest.json"
    assert stub.calls == {"part-0000": 1, "part-0001": 1, "part-0002": 1}
    manifest = manifest_of(s3, "r1")
    assert manifest["counts"]["succeeded"] == 115
    assert manifest["counts"]["quarantined"] == 5 and manifest["counts"]["total"] == 120
    assert manifest["function_versions"]["worker"] == ["7"]
    assert manifest["config"]["max_file_bytes"] == 2147483648
    assert (
        s3.list_objects_v2(Bucket=BUCKET, Prefix="runs/r1/output/")["KeyCount"] == 115
    )


def test_a_partition_that_fails_once_is_retried_after_a_wait(s3, inputs):
    stub = StubWorker({"part-0001": 1})
    result = start_run(stub, run_id="r1")

    assert result.status is InvocationStatus.SUCCEEDED
    assert stub.calls["part-0001"] == 2
    assert manifest_of(s3, "r1")["counts"]["failed"] == 0
    assert "part-0001-retry-wait" in operation_names(result.operations)


def test_a_partition_that_always_fails_is_marked_failed_and_the_run_completes(
    s3, inputs
):
    stub = StubWorker({"part-0002": ALWAYS})
    result = start_run(stub, run_id="r1")

    assert result.status is InvocationStatus.SUCCEEDED
    assert stub.calls["part-0002"] == 2  # never a third call
    manifest = manifest_of(s3, "r1")
    failed = [e for e in manifest["files"] if e["status"] == "failed"]
    assert len(failed) == manifest["counts"]["failed"] > 0
    assert all(e["error"].startswith("partition failed:") for e in failed)
    assert manifest["counts"]["total"] == 120


def test_operation_names_depend_only_on_the_run_structure(s3, inputs):
    names = []
    for run_id in ("run-a", "run-b"):
        result = start_run(
            StubWorker({"part-0001": 1, "part-0002": ALWAYS}), run_id=run_id
        )
        names.append(sorted(operation_names(result.operations)))
    assert names[0] == names[1]
    assert all(NAME_PATTERN.match(n) for n in names[0]), names[0]
    assert {"plan", "partitions", "merge"} <= set(names[0])


def test_retry_run_works_only_on_the_failed_files(s3, inputs):
    start_run(StubWorker({"part-0002": ALWAYS}), run_id="r1")
    original = s3.get_object(Bucket=BUCKET, Key="runs/r1/manifest.json")["Body"].read()
    failed = sorted(
        e["key"] for e in json.loads(original)["files"] if e["status"] == "failed"
    )

    result = start_run(StubWorker(), run_id="r2", retry_of="r1")

    assert result.status is InvocationStatus.SUCCEEDED
    manifest = manifest_of(s3, "r2")
    assert manifest["retry_of"] == "r1"
    assert sorted(e["key"] for e in manifest["files"]) == failed
    assert (
        s3.get_object(Bucket=BUCKET, Key="runs/r1/manifest.json")["Body"].read()
        == original
    )
    assert (
        start_run(StubWorker(), run_id="r3", retry_of="r2").status
        is InvocationStatus.FAILED
    )


def test_oversize_and_empty_files_are_listed_and_a_retry_picks_up_oversize(s3):
    put_inputs(s3, {"ok.txt": b"12345", "empty.txt": b"", "huge.txt": b"x" * 500})
    start_run(StubWorker(), run_id="r1", max_file_bytes=100)
    status = {e["key"]: e["status"] for e in manifest_of(s3, "r1")["files"]}
    assert status == {
        "input/ok.txt": "succeeded",
        "input/empty.txt": "empty",
        "input/huge.txt": "oversize",
    }

    start_run(StubWorker(), run_id="r2", retry_of="r1")  # the stack ceiling now applies
    assert [(e["key"], e["status"]) for e in manifest_of(s3, "r2")["files"]] == [
        ("input/huge.txt", "succeeded")
    ]


def test_the_plan_reads_every_page_of_the_listing(s3):
    for i in range(1105):  # S3 returns 1,000 keys per page
        s3.put_object(Bucket=BUCKET, Key=f"input/f{i:05d}", Body=b"x")
    config = lib.parse_event(
        {"run_id": "r1", "input_prefix": "input/", "max_files_per_partition": 500},
        "input/",
        10**9,
    )
    plan = orchestrator.plan_run(config)(MagicMock())
    assert len(plan["partition_ids"]) == 3


def test_a_plan_over_the_partition_cap_fails(s3, inputs, monkeypatch):
    monkeypatch.setattr(lib, "MAX_PARTITIONS", 2)
    monkeypatch.setattr(orchestrator, "RETRY_WAIT_SECONDS", 0)
    result = start_run(StubWorker(), run_id="r1")
    assert result.status is InvocationStatus.FAILED
    assert "more than the limit of 2" in result.error.message


def test_retry_of_a_run_without_a_manifest_fails(s3, inputs):
    result = start_run(StubWorker(), run_id="r2", retry_of="nope")
    assert result.status is InvocationStatus.FAILED
    assert "No manifest found" in result.error.message


@pytest.mark.parametrize(
    "event, setting, word",
    [
        ({"run_id": "not valid!"}, None, "run_id"),
        ({"run_id": "r1"}, ("ALLOWED_INPUT_PREFIX", ""), "InputPrefix"),
        (
            {"run_id": "r1", "max_file_bytes": 1001},
            ("MAX_FILE_BYTES", 1000),
            "MaxFileBytes",
        ),
    ],
)
def test_bad_input_fails_before_any_s3_call(
    s3, inputs, monkeypatch, event, setting, word
):
    s3_spy = MagicMock()
    monkeypatch.setattr(orchestrator, "s3", s3_spy)
    if setting:
        monkeypatch.setattr(orchestrator, setting[0], setting[1])
    stub = StubWorker()

    result = start_run(stub, **event)

    assert result.status is InvocationStatus.FAILED and word in result.error.message
    assert s3_spy.method_calls == [] and not stub.calls
