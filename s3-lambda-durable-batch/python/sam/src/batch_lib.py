# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Helpers shared by the orchestrator and the worker: validation, S3 keys, planning."""

import json
import re
from datetime import datetime, timezone

RUN_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
PARTITION_ID_PATTERN = re.compile(r"^part-\d{4}$")
STATUSES = ("succeeded", "skipped", "failed", "quarantined", "oversize", "empty")
MAX_ERROR_CHARS = 200

# Keep this at least 2 below the account's unreserved Lambda concurrency (the
# orchestrator and every worker count against it).
DEFAULT_MAX_CONCURRENCY = 5

# A durable execution allows 30,000 operations. This design uses 4 fixed ones,
# 2 per partition (map child and worker invoke) and 2 more for each partition that
# retries (wait and second invoke). At 7,000 partitions, even if every one retries,
# that is 4 + 4 x 7,000 = 28,004, so the manifest still gets written.
MAX_PARTITIONS = 7_000


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def validate_run_id(value, field="run_id") -> str:
    if not isinstance(value, str) or not RUN_ID_PATTERN.match(value):
        raise ValueError(
            f"{field} must match ^[A-Za-z0-9_-]{{1,64}}$ (it is also the durable execution name)"
        )
    return value


def validate_partition_id(value) -> str:
    if not isinstance(value, str) or not PARTITION_ID_PATTERN.match(value):
        raise ValueError("partition_id must look like part-0007")
    return value


def _positive_int(event: dict, name: str, default: int) -> int:
    value = event.get(name, default)
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f"{name} must be a positive integer")
    return value


def parse_event(event: dict, allowed_prefix: str, max_file_bytes_ceiling: int) -> dict:
    """Validate the start event, run_id first. Nothing here calls S3."""
    run_id = validate_run_id(event.get("run_id"))
    # The template enforces this too. An empty prefix would open the whole bucket.
    if not allowed_prefix.endswith("/") or allowed_prefix.startswith(("/", "runs/")):
        raise ValueError(
            "The stack's InputPrefix must be non-empty, end with '/', and not start "
            "with '/' or 'runs/'. Redeploy with a valid InputPrefix, such as 'input/'."
        )
    retry_of = event.get("retry_of")
    if retry_of is not None:
        validate_run_id(retry_of, "retry_of")
        if retry_of == run_id:
            raise ValueError("retry_of must be a different run than run_id")
    input_prefix = event.get("input_prefix")
    if not isinstance(input_prefix, str) or not input_prefix.startswith(allowed_prefix):
        raise ValueError(
            f"input_prefix must be a string that starts with '{allowed_prefix}', "
            "the InputPrefix the stack was deployed with"
        )
    max_file_bytes = _positive_int(event, "max_file_bytes", max_file_bytes_ceiling)
    if max_file_bytes > max_file_bytes_ceiling:  # an event can lower the ceiling only
        raise ValueError(
            f"max_file_bytes {max_file_bytes} is above the stack's MaxFileBytes "
            f"{max_file_bytes_ceiling}. Lower it, or redeploy with a higher MaxFileBytes."
        )
    return {
        "run_id": run_id,
        "retry_of": retry_of,
        "input_prefix": input_prefix,
        "max_files_per_partition": _positive_int(event, "max_files_per_partition", 50),
        "max_bytes_per_partition": _positive_int(
            event, "max_bytes_per_partition", 512 * 1024 * 1024
        ),
        "max_file_bytes": max_file_bytes,
        "max_concurrency": _positive_int(
            event, "max_concurrency", DEFAULT_MAX_CONCURRENCY
        ),
    }


def run_key(run_id: str, *parts: str) -> str:
    """Key under runs/<run_id>/, for example run_key("r1", "plan", "part-0000.json")."""
    return "/".join(("runs", run_id) + parts)


def read_json(s3, bucket: str, key: str):
    return json.loads(s3.get_object(Bucket=bucket, Key=key)["Body"].read())


def write_json(s3, bucket: str, key: str, document) -> None:
    s3.put_object(
        Bucket=bucket,
        Key=key,
        Body=json.dumps(document, sort_keys=True).encode("utf-8"),
        ContentType="application/json",
    )


def list_input_objects(s3, bucket: str, prefix: str) -> list:
    """Every object under prefix (all pages) as {key, size, etag}, sorted by key."""
    objects = []
    for page in s3.get_paginator("list_objects_v2").paginate(
        Bucket=bucket, Prefix=prefix
    ):
        for item in page.get("Contents", []):
            if not item["Key"].endswith("/"):
                objects.append(
                    {
                        "key": item["Key"],
                        "size": item["Size"],
                        "etag": item["ETag"].strip('"'),
                    }
                )
    return sorted(objects, key=lambda o: o["key"])


def entry(file, status, output_key=None, output_sha256=None, error=None) -> dict:
    """One file's record in a part file and in the manifest."""
    return {
        "key": file["key"],
        "size": file["size"],
        "etag": file["etag"],
        "status": status,
        "output_key": output_key,
        "output_sha256": output_sha256,
        "error": error,
    }


def select_retry_candidates(objects: list, previous: dict, max_file_bytes: int) -> list:
    """Objects that failed last time, are not in the old manifest, or were oversize
    and now fit."""
    if previous.get("retry_of"):
        raise ValueError(
            "retry_of points at a run that was itself a retry. Use the original run."
        )
    old = {e["key"]: e for e in previous["files"]}
    return [
        o
        for o in objects
        if o["key"] not in old
        or old[o["key"]]["status"] == "failed"
        or (old[o["key"]]["status"] == "oversize" and o["size"] <= max_file_bytes)
    ]


def plan_partitions(files: list, max_files: int, max_bytes: int) -> list:
    """First-fit decreasing. A file over max_bytes gets a partition of its own."""
    partitions = []  # each is [bytes, files]
    for obj in sorted(files, key=lambda f: (-f["size"], f["key"])):
        for partition in partitions:
            if (
                len(partition[1]) < max_files
                and partition[0] + obj["size"] <= max_bytes
            ):
                partition[0] += obj["size"]
                partition[1].append(obj)
                break
        else:
            partitions.append([obj["size"], [obj]])
    return [sorted(files, key=lambda f: f["key"]) for _, files in partitions]


def build_manifest(config, started_at, finished_at, function_versions, entries):
    entries = sorted(entries, key=lambda e: e["key"])
    counts = {status: 0 for status in STATUSES}
    for e in entries:
        counts[e["status"]] += 1
    return {
        "run_id": config["run_id"],
        "retry_of": config["retry_of"],
        "started_at": started_at,
        "finished_at": finished_at,
        "config": {k: v for k, v in config.items() if k not in ("run_id", "retry_of")},
        "function_versions": function_versions,
        "counts": {**counts, "total": len(entries)},
        "files": entries,
    }
