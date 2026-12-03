# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Run one scheduled job and record the attempt.

Every imported schedule targets this one function and names its job in the
payload, so the number of schedules matches the number of crontab lines without
one Lambda function per line.

The payload is built by tools/import_crontab.py and looks like this, with the
angle-bracket keywords replaced by EventBridge Scheduler at invocation time:

    {
      "job": "nightly-report",
      "scheduledTime": "<aws.scheduler.scheduled-time>",
      "executionId":   "<aws.scheduler.execution-id>",
      "attempt":       "<aws.scheduler.attempt-number>",
      "scheduleArn":   "<aws.scheduler.schedule-arn>"
    }

`scheduledTime` is the window the run belongs to, not the moment the function
started. Keying run history on it is what makes a retry, and a catch-up replay,
address the same record instead of creating a second one.
"""

import datetime as dt
import json
import logging
import os
import time

import boto3
from botocore.exceptions import ClientError

logger = logging.getLogger()
logger.setLevel(os.environ.get("LOG_LEVEL", "INFO"))

TABLE_NAME = os.environ["RUN_HISTORY_TABLE"]
METRIC_NAMESPACE = os.environ["METRIC_NAMESPACE"]
RETENTION_DAYS = int(os.environ.get("RUN_HISTORY_RETENTION_DAYS", "90"))

_dynamodb = boto3.resource("dynamodb")
_table = _dynamodb.Table(TABLE_NAME)
_cloudwatch = boto3.client("cloudwatch")

STATUS_RUNNING = "RUNNING"
STATUS_COMPLETED = "COMPLETED"
STATUS_FAILED = "FAILED"

MARKER_SK = "marker"


class AlreadyCompleted(Exception):
    """This job already completed this window, so there is nothing to do."""


# ---------------------------------------------------------------------------
# The jobs themselves.
#
# Two stand-ins for whatever the crontab used to call. Replace the bodies with
# real work, or have them invoke another function; the surrounding bookkeeping
# does not change.
# ---------------------------------------------------------------------------
def nightly_report(event: dict) -> dict:
    logger.info("building nightly report for window %s", event["scheduledTime"])
    return {"rows": 42}


def hourly_sync(event: dict) -> dict:
    logger.info("syncing for window %s", event["scheduledTime"])
    return {"synced": 7}


JOBS = {
    "nightly-report": nightly_report,
    "hourly-sync": hourly_sync,
}


def _expires_at() -> int:
    return int(time.time()) + RETENTION_DAYS * 86400


def _claim_window(job: str, scheduled_time: str, execution_id: str,
                  attempt: int, schedule_arn: str) -> None:
    """Write the RUNNING record, refusing to re-run a completed window.

    The condition is the idempotency guarantee the catch-up function relies on:
    replaying a window that already finished is a no-op rather than a second run.
    A window left RUNNING by a timed-out invocation is allowed through, so a
    genuine retry still works.
    """
    now = dt.datetime.now(dt.timezone.utc).isoformat()
    try:
        _table.put_item(
            Item={
                "pk": f"job#{job}",
                "sk": f"run#{scheduled_time}",
                "job": job,
                "scheduledTime": scheduled_time,
                "status": STATUS_RUNNING,
                "startedAt": now,
                "executionId": execution_id,
                "attempt": attempt,
                "scheduleArn": schedule_arn,
                "expiresAt": _expires_at(),
            },
            ConditionExpression="attribute_not_exists(sk) OR #s <> :completed",
            ExpressionAttributeNames={"#s": "status"},
            ExpressionAttributeValues={":completed": STATUS_COMPLETED},
        )
    except ClientError as error:
        if error.response["Error"]["Code"] == "ConditionalCheckFailedException":
            raise AlreadyCompleted(
                f"{job} already completed window {scheduled_time}"
            ) from error
        raise


def _record_completion(job: str, scheduled_time: str, result: dict,
                       duration_ms: int) -> None:
    now = dt.datetime.now(dt.timezone.utc).isoformat()
    _table.update_item(
        Key={"pk": f"job#{job}", "sk": f"run#{scheduled_time}"},
        UpdateExpression=(
            "SET #s = :status, completedAt = :now, durationMs = :ms, "
            "#r = :result"
        ),
        ExpressionAttributeNames={"#s": "status", "#r": "result"},
        ExpressionAttributeValues={
            ":status": STATUS_COMPLETED,
            ":now": now,
            ":ms": duration_ms,
            ":result": json.dumps(result)[:1024],
        },
    )

    # The marker is what catch-up reads to work out which windows it missed.
    # Only move it forward, so replaying an older window cannot rewind it. A
    # failed condition means the marker is already newer, which is the expected
    # outcome of a catch-up replay and not an error.
    try:
        _table.update_item(
            Key={"pk": f"job#{job}", "sk": MARKER_SK},
            UpdateExpression=(
                "SET lastCompletedScheduledTime = :t, lastCompletedAt = :now, "
                "#j = :job"
            ),
            ConditionExpression=(
                "attribute_not_exists(lastCompletedScheduledTime) "
                "OR lastCompletedScheduledTime < :t"
            ),
            ExpressionAttributeNames={"#j": "job"},
            ExpressionAttributeValues={
                ":t": scheduled_time, ":now": now, ":job": job,
            },
        )
    except ClientError as error:
        if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        logger.info(
            "marker for %s already past %s; leaving it alone", job, scheduled_time
        )


def _record_failure(job: str, scheduled_time: str, message: str) -> None:
    _table.update_item(
        Key={"pk": f"job#{job}", "sk": f"run#{scheduled_time}"},
        UpdateExpression="SET #s = :status, failedAt = :now, #e = :error",
        ExpressionAttributeNames={"#s": "status", "#e": "error"},
        ExpressionAttributeValues={
            ":status": STATUS_FAILED,
            ":now": dt.datetime.now(dt.timezone.utc).isoformat(),
            ":error": message[:1024],
        },
    )


def _emit_completion_metric(job: str) -> None:
    """Publish the business-completion marker the alarm watches for.

    The alarm treats missing data as breaching, so this metric only ever needs
    to say "it finished". Silence is the alarm condition.
    """
    _cloudwatch.put_metric_data(
        Namespace=METRIC_NAMESPACE,
        MetricData=[{
            "MetricName": "JobCompleted",
            "Dimensions": [{"Name": "JobName", "Value": job}],
            "Value": 1,
            "Unit": "Count",
        }],
    )


def lambda_handler(event, context):
    job = event.get("job")
    if job not in JOBS:
        # Not retryable: a bad job name will still be bad on the next attempt.
        raise ValueError(
            f"unknown job {job!r}; known jobs are {sorted(JOBS)}"
        )

    scheduled_time = event.get("scheduledTime")
    if not scheduled_time or scheduled_time.startswith("<aws.scheduler"):
        raise ValueError(
            "scheduledTime missing. The schedule payload must contain the "
            "literal '<aws.scheduler.scheduled-time>', which EventBridge "
            "Scheduler substitutes at invocation time."
        )

    execution_id = event.get("executionId", "manual")
    attempt = int(event.get("attempt") or 1)
    schedule_arn = event.get("scheduleArn", "")

    try:
        _claim_window(job, scheduled_time, execution_id, attempt, schedule_arn)
    except AlreadyCompleted as skip:
        logger.info("%s", skip)
        return {"job": job, "scheduledTime": scheduled_time, "status": "SKIPPED"}

    started = time.monotonic()
    try:
        result = JOBS[job](event)
    except Exception as error:                       # noqa: BLE001
        logger.exception("job %s failed for window %s", job, scheduled_time)
        _record_failure(job, scheduled_time, str(error))
        # Re-raised so Scheduler's retry policy applies and the DLQ sees it.
        raise

    duration_ms = int((time.monotonic() - started) * 1000)
    _record_completion(job, scheduled_time, result, duration_ms)
    _emit_completion_metric(job)

    logger.info(
        "job %s completed window %s in %sms", job, scheduled_time, duration_ms
    )
    return {
        "job": job,
        "scheduledTime": scheduled_time,
        "status": STATUS_COMPLETED,
        "durationMs": duration_ms,
    }
