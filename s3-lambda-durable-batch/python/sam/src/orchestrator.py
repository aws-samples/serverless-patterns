# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Durable orchestrator: plan, fan out to a worker per partition, write a manifest.

Code outside a step runs again on every replay, so S3 calls and clocks live inside
steps, and operation names come only from partition IDs.
"""

import os

import boto3

from aws_durable_execution_sdk_python import (
    DurableContext,
    StepContext,
    durable_execution,
    durable_step,
)
from aws_durable_execution_sdk_python.config import (
    CompletionConfig,
    Duration,
    MapConfig,
)
from aws_durable_execution_sdk_python.exceptions import InvokeError

import batch_lib as lib

BUCKET_NAME = os.environ["BUCKET_NAME"]
WORKER_FUNCTION_ARN = os.environ["WORKER_FUNCTION_ARN"]
ALLOWED_INPUT_PREFIX = os.environ["ALLOWED_INPUT_PREFIX"]
MAX_FILE_BYTES = int(os.environ["MAX_FILE_BYTES"])  # the template checks it is a number
RETRY_WAIT_SECONDS = int(os.environ.get("RETRY_WAIT_SECONDS", 60))  # tests lower it

s3 = boto3.client("s3")


@durable_step
def plan_run(step_context: StepContext, config: dict) -> dict:
    """Step 1: list the input, pack partitions, write the plan files."""
    run_id, max_file_bytes = config["run_id"], config["max_file_bytes"]
    started_at = lib.utc_now()
    objects = lib.list_input_objects(s3, BUCKET_NAME, config["input_prefix"])

    if config["retry_of"]:
        try:
            previous = lib.read_json(
                s3, BUCKET_NAME, lib.run_key(config["retry_of"], "manifest.json")
            )
        except s3.exceptions.NoSuchKey:
            raise ValueError(f"No manifest found for retry_of {config['retry_of']}")
        objects = lib.select_retry_candidates(objects, previous, max_file_bytes)

    # Empty and oversize files are listed in the manifest and not processed.
    packable, listed_only = [], []
    for obj in objects:
        if obj["size"] == 0:
            listed_only.append(lib.entry(obj, "empty"))
        elif obj["size"] > max_file_bytes:
            error = f"size {obj['size']} is over max_file_bytes {max_file_bytes}"
            listed_only.append(lib.entry(obj, "oversize", error=error))
        else:
            packable.append(obj)

    partitions = lib.plan_partitions(
        packable, config["max_files_per_partition"], config["max_bytes_per_partition"]
    )
    if len(partitions) > lib.MAX_PARTITIONS:
        raise ValueError(
            f"The plan needs {len(partitions)} partitions, more than the limit of "
            f"{lib.MAX_PARTITIONS}. Raise max_files_per_partition or "
            "max_bytes_per_partition, narrow input_prefix, or split the input "
            "across several runs."
        )
    partition_ids = [f"part-{i:04d}" for i in range(len(partitions))]
    for partition_id, files in zip(partition_ids, partitions):
        key = lib.run_key(run_id, "plan", f"{partition_id}.json")
        lib.write_json(s3, BUCKET_NAME, key, {"files": files})
    lib.write_json(
        s3, BUCKET_NAME, lib.run_key(run_id, "plan", "skipped.json"), listed_only
    )

    step_context.logger.info("Planned %d partitions", len(partition_ids))
    # Only IDs go back through the checkpoint (a durable operation's payload is 1 MB).
    return {"partition_ids": partition_ids, "started_at": started_at}


@durable_step
def merge_run(
    step_context: StepContext,
    config: dict,
    started_at: str,
    partition_ids: list,
    partition_errors: dict,
) -> dict:
    """Step 3: read the part files and write the manifest."""
    run_id = config["run_id"]
    entries = lib.read_json(
        s3, BUCKET_NAME, lib.run_key(run_id, "plan", "skipped.json")
    )
    worker_versions = set()
    for partition_id in partition_ids:
        if partition_id in partition_errors:  # the worker failed twice: no part file
            plan = lib.read_json(
                s3, BUCKET_NAME, lib.run_key(run_id, "plan", f"{partition_id}.json")
            )
            error = f"partition failed: {partition_errors[partition_id]}"
            entries += [lib.entry(f, "failed", error=error) for f in plan["files"]]
        else:
            part = lib.read_json(
                s3, BUCKET_NAME, lib.run_key(run_id, "parts", f"{partition_id}.json")
            )
            entries += part["files"]
            worker_versions.add(part["function_version"])

    manifest = lib.build_manifest(
        config,
        started_at,
        lib.utc_now(),
        {
            "orchestrator": os.environ.get("AWS_LAMBDA_FUNCTION_VERSION", "unknown"),
            "worker": sorted(worker_versions),
        },
        entries,
    )
    key = lib.run_key(run_id, "manifest.json")
    lib.write_json(s3, BUCKET_NAME, key, manifest)
    step_context.logger.info("Wrote manifest: %s", manifest["counts"])
    return {"manifest_key": key, "counts": manifest["counts"]}


def make_partition_handler(run_id: str):
    """Build the function that context.map runs for each partition ID."""

    def process_partition(ctx: DurableContext, partition_id: str, index, items):
        payload = {"run_id": run_id, "partition_id": partition_id}
        try:
            return ctx.invoke(WORKER_FUNCTION_ARN, payload, name=partition_id)
        except InvokeError as err:
            ctx.logger.warning("%s failed, retrying once: %s", partition_id, err)
        # A durable wait costs no compute. It gives a throttled worker time to recover.
        ctx.wait(
            Duration.from_seconds(RETRY_WAIT_SECONDS), name=f"{partition_id}-retry-wait"
        )
        # If this fails too, the map records the failure and carries on.
        return ctx.invoke(WORKER_FUNCTION_ARN, payload, name=f"{partition_id}-retry")

    return process_partition


@durable_execution
def lambda_handler(event: dict, context: DurableContext) -> dict:
    config = lib.parse_event(event, ALLOWED_INPUT_PREFIX, MAX_FILE_BYTES)
    context.logger.info("Starting run %s", config["run_id"])

    plan = context.step(plan_run(config), name="plan")
    partition_ids = plan["partition_ids"]

    partition_errors = {}
    if partition_ids:
        results = context.map(
            partition_ids,
            make_partition_handler(config["run_id"]),
            name="partitions",
            config=MapConfig(
                max_concurrency=config["max_concurrency"],
                completion_config=CompletionConfig.all_completed(),
                item_namer=lambda partition_id, index: partition_id,
            ),
        )
        for item in results.failed():
            message = (item.error and item.error.message) or "unknown error"
            partition_errors[partition_ids[item.index]] = message[: lib.MAX_ERROR_CHARS]

    return context.step(
        merge_run(config, plan["started_at"], partition_ids, partition_errors),
        name="merge",
    )
