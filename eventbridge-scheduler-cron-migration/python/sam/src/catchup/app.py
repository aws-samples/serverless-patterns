# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Replay scheduled windows that elapsed while no schedule was running.

A crontab on a VM has no memory: if the host was down, or the schedule was
disabled during a rollback, or a deployment replaced the stack between 02:00 and
02:05, the 02:00 run is simply gone and nothing notices. This function closes
that gap.

For every schedule in the group it reads the last completed window from the
run-history marker, lists the windows that should have fired since, and invokes
the dispatcher once per window with that window's scheduled time. The
dispatcher's conditional write makes each replay idempotent, so running this
twice does not run a job twice.

Invoked by the one-time schedule that tools/import_crontab.py --schedule-catchup
creates after a deploy, or by hand with an empty payload.
"""

import datetime as dt
import json
import logging
import os
from zoneinfo import ZoneInfo

import boto3

import cron_match

logger = logging.getLogger()
logger.setLevel(os.environ.get("LOG_LEVEL", "INFO"))

TABLE_NAME = os.environ["RUN_HISTORY_TABLE"]
DISPATCHER = os.environ["DISPATCHER_FUNCTION_NAME"]
GROUP_NAME = os.environ["SCHEDULE_GROUP_NAME"]
DEFAULT_TIMEZONE = os.environ.get("SCHEDULE_TIMEZONE", "UTC")

# A deployment gap is hours, not months. Capping the lookback stops a first run
# against an empty table from replaying a year of windows.
DEFAULT_LOOKBACK_HOURS = 24
MAX_REPLAYS_PER_JOB = 50

# The format EventBridge Scheduler uses for <aws.scheduler.scheduled-time>, e.g.
# 2022-03-22T18:59:43Z. Replays must use the same spelling so they address the
# same run-history item a live invocation would.
SCHEDULED_TIME_FORMAT = "%Y-%m-%dT%H:%M:%SZ"

_table = boto3.resource("dynamodb").Table(TABLE_NAME)
_scheduler = boto3.client("scheduler")
_lambda = boto3.client("lambda")


def _list_group_schedules() -> list:
    schedules, token = [], None
    while True:
        kwargs = {"GroupName": GROUP_NAME, "MaxResults": 100}
        if token:
            kwargs["NextToken"] = token
        page = _scheduler.list_schedules(**kwargs)
        schedules.extend(page.get("Schedules", []))
        token = page.get("NextToken")
        if not token:
            return schedules


def _job_name_from_target(schedule: dict) -> str:
    """Read the job name out of the schedule's own payload."""
    raw_input = (schedule.get("Target") or {}).get("Input") or "{}"
    try:
        return json.loads(raw_input).get("job") or ""
    except json.JSONDecodeError:
        return ""


def _last_completed(job: str) -> str:
    item = _table.get_item(
        Key={"pk": f"job#{job}", "sk": "marker"}
    ).get("Item") or {}
    return item.get("lastCompletedScheduledTime") or ""


def _replay(job: str, scheduled_time: str) -> str:
    """Invoke the dispatcher for one window. Returns its reported status."""
    response = _lambda.invoke(
        FunctionName=DISPATCHER,
        InvocationType="RequestResponse",
        Payload=json.dumps({
            "job": job,
            "scheduledTime": scheduled_time,
            "executionId": f"catchup-{scheduled_time}",
            "attempt": 1,
            "scheduleArn": "catch-up",
        }).encode(),
    )
    payload = json.loads(response["Payload"].read() or b"{}")
    if response.get("FunctionError"):
        logger.error("replay of %s %s failed: %s", job, scheduled_time, payload)
        return "FAILED"
    return payload.get("status", "UNKNOWN")


def lambda_handler(event, context):
    event = event or {}
    dry_run = bool(event.get("dryRun"))
    lookback_hours = int(event.get("lookbackHours") or DEFAULT_LOOKBACK_HOURS)
    only_jobs = set(event.get("jobs") or [])

    now_utc = dt.datetime.now(dt.timezone.utc)
    report = []

    for schedule in _list_group_schedules():
        name = schedule["Name"]
        detail = _scheduler.get_schedule(Name=name, GroupName=GROUP_NAME)

        job = _job_name_from_target(detail)
        if not job or (only_jobs and job not in only_jobs):
            continue

        expression = detail.get("ScheduleExpression", "")
        zone_name = detail.get("ScheduleExpressionTimezone") or DEFAULT_TIMEZONE
        try:
            zone = ZoneInfo(zone_name)
        except Exception:                                   # noqa: BLE001
            logger.warning("schedule %s has unknown time zone %s", name, zone_name)
            zone = ZoneInfo("UTC")

        # Windows are evaluated in the schedule's own time zone, the same way
        # EventBridge Scheduler evaluates the expression.
        marker = _last_completed(job)
        if marker:
            start_utc = dt.datetime.strptime(
                marker, SCHEDULED_TIME_FORMAT
            ).replace(tzinfo=dt.timezone.utc)
        else:
            start_utc = now_utc - dt.timedelta(hours=lookback_hours)
            logger.info(
                "no marker for %s; looking back %sh", job, lookback_hours
            )

        try:
            missed = cron_match.occurrences(
                expression,
                start_utc.astimezone(zone),
                now_utc.astimezone(zone),
                limit=MAX_REPLAYS_PER_JOB,
            )
        except cron_match.UnsupportedExpression as error:
            logger.warning("skipping %s: %s", name, error)
            report.append({"job": job, "skipped": str(error)})
            continue

        windows = [
            window.astimezone(dt.timezone.utc).strftime(SCHEDULED_TIME_FORMAT)
            for window in missed
        ]

        if dry_run:
            report.append({"job": job, "wouldReplay": windows})
            continue

        statuses = {}
        for window in windows:
            statuses[window] = _replay(job, window)

        if windows:
            logger.info("replayed %s windows for %s", len(windows), job)
        report.append({
            "job": job,
            "timezone": zone_name,
            "expression": expression,
            "replayed": statuses,
        })

    return {
        "ranAt": now_utc.strftime(SCHEDULED_TIME_FORMAT),
        "dryRun": dry_run,
        "jobs": report,
    }
