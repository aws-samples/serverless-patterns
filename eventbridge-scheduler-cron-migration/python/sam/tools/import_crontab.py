#!/usr/bin/env python3
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Create one EventBridge Scheduler schedule per crontab line.

Reads a crontab (or an equivalent schedule.json), converts each entry to a
Scheduler cron expression, and creates a schedule that targets the dispatcher
Lambda function, with an explicit time zone, a retry policy and a dead-letter
queue.

Run it with --dry-run first. It prints what it would create, including any line
it refuses, and touches nothing.

    python3 tools/import_crontab.py --crontab tools/examples/crontab \\
        --dispatcher-arn <DispatcherFunctionArn> \\
        --role-arn <SchedulerInvokeRoleArn> \\
        --group <ScheduleGroupName> \\
        --dlq-arn <ScheduleDeadLetterQueueArn> \\
        --timezone America/New_York \\
        --dry-run

Migrating one job at a time: pass --only to import a single job, or --disabled
to create every schedule in the DISABLED state and enable them individually once
you have compared a run against the old crontab.
"""

import argparse
import datetime as dt
import json
import re
import sys

from cron_to_scheduler import UnsupportedCronError, to_scheduler_expression

# boto3 is imported inside the functions that call AWS, so --dry-run works on a
# machine with nothing installed. Converting and checking a crontab is the part
# you want to run first, and it needs no credentials and no dependencies.

# Schedule names accept [0-9a-zA-Z-_.] and are capped at 64 characters.
NAME_ALLOWED_RE = re.compile(r"[^0-9a-zA-Z._-]+")
NAME_MAX_LENGTH = 64

# A crontab environment assignment, e.g. MAILTO="ops@example.com".
ENV_ASSIGNMENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*\s*=")

# "# job: nightly-report" names the entry on the following line.
JOB_COMMENT_RE = re.compile(r"^#\s*job:\s*(\S+)", re.IGNORECASE)

# The payload every schedule sends. The angle-bracket keywords are context
# attributes EventBridge Scheduler substitutes at invocation time; they must
# reach the API as literal text.
def _build_input(job: str, command: str) -> str:
    return json.dumps({
        "job": job,
        "scheduledTime": "<aws.scheduler.scheduled-time>",
        "executionId": "<aws.scheduler.execution-id>",
        "attempt": "<aws.scheduler.attempt-number>",
        "scheduleArn": "<aws.scheduler.schedule-arn>",
        "command": command,
    })


def sanitise_name(raw: str) -> str:
    """Turn a job label into a legal schedule name."""
    name = NAME_ALLOWED_RE.sub("-", raw).strip("-._")
    return (name or "job")[:NAME_MAX_LENGTH]


def _job_name_from_command(command: str) -> str:
    """Derive a job name from the command when no `# job:` comment is given."""
    first_word = command.split()[0] if command.split() else "job"
    base = first_word.rsplit("/", 1)[-1]
    return sanitise_name(base.rsplit(".", 1)[0] or base)


def parse_crontab(text: str) -> tuple:
    """Return (entries, problems) for a crontab file.

    An entry is {"name", "cron", "command", "line"}. A problem is
    {"line", "lineNumber", "reason"} for a line Scheduler cannot express; the
    caller decides whether to continue.
    """
    entries, problems = [], []
    pending_name = None

    for number, raw_line in enumerate(text.splitlines(), start=1):
        line = raw_line.strip()
        if not line:
            continue

        if line.startswith("#"):
            match = JOB_COMMENT_RE.match(line)
            if match:
                pending_name = match.group(1)
            continue

        if ENV_ASSIGNMENT_RE.match(line):
            # MAILTO, PATH, SHELL and friends have no schedule equivalent.
            continue

        fields = line.split()
        if line.startswith("@"):
            schedule_text, command = fields[0], " ".join(fields[1:])
        elif len(fields) >= 6:
            schedule_text, command = " ".join(fields[:5]), " ".join(fields[5:])
        else:
            problems.append({
                "line": line, "lineNumber": number,
                "reason": "not enough fields for a schedule and a command",
            })
            pending_name = None
            continue

        try:
            expression = to_scheduler_expression(schedule_text)
        except UnsupportedCronError as error:
            problems.append({
                "line": line, "lineNumber": number, "reason": str(error),
            })
            pending_name = None
            continue

        entries.append({
            "name": sanitise_name(pending_name or _job_name_from_command(command)),
            "cron": expression,
            "command": command,
            "line": line,
        })
        pending_name = None

    return entries, problems


def parse_schedule_json(text: str) -> tuple:
    """Read the same entries from a schedule.json file.

    {"timezone": "...", "jobs": [{"name": "...", "cron": "0 2 * * *",
                                  "command": "..."}]}
    """
    document = json.loads(text)
    entries, problems = [], []

    for index, job in enumerate(document.get("jobs", []), start=1):
        raw = job.get("cron", "")
        try:
            expression = to_scheduler_expression(raw)
        except UnsupportedCronError as error:
            problems.append({
                "line": json.dumps(job), "lineNumber": index,
                "reason": str(error),
            })
            continue
        entries.append({
            "name": sanitise_name(job.get("name") or f"job-{index}"),
            "cron": expression,
            "command": job.get("command", ""),
            "line": json.dumps(job),
        })

    return entries, problems, document.get("timezone")


def put_schedule(client, entry: dict, args) -> str:
    """Create or update one schedule. Returns "created" or "updated"."""
    request = {
        "Name": entry["name"],
        "GroupName": args.group,
        "ScheduleExpression": entry["cron"],
        "ScheduleExpressionTimezone": args.timezone,
        "Description": f"Imported from cron: {entry['line']}"[:512],
        "State": "DISABLED" if args.disabled else "ENABLED",
        "FlexibleTimeWindow": {"Mode": "OFF"},
        "Target": {
            "Arn": args.dispatcher_arn,
            "RoleArn": args.role_arn,
            "Input": _build_input(entry["name"], entry["command"]),
            "RetryPolicy": {
                "MaximumRetryAttempts": args.retry_attempts,
                "MaximumEventAgeInSeconds": args.max_event_age,
            },
        },
    }
    if args.dlq_arn:
        request["Target"]["DeadLetterConfig"] = {"Arn": args.dlq_arn}

    from botocore.exceptions import ClientError

    try:
        client.create_schedule(**request)
        return "created"
    except ClientError as error:
        if error.response["Error"]["Code"] != "ConflictException":
            raise
        # Re-running the import is expected during a migration, so an existing
        # schedule is updated in place rather than treated as a failure.
        client.update_schedule(**request)
        return "updated"


def schedule_catchup(client, args) -> str:
    """Create a one-time schedule that runs the catch-up function shortly.

    Created through the API, not CloudFormation: AWS::Scheduler::Schedule has no
    ActionAfterCompletion property, and a finished one-time schedule keeps
    counting against the region's schedule quota until something deletes it.
    ActionAfterCompletion=DELETE makes the schedule clean itself up.
    """
    run_at = dt.datetime.now(dt.timezone.utc) + dt.timedelta(
        minutes=args.catchup_delay_minutes)
    name = sanitise_name(f"catchup-{run_at.strftime('%Y%m%dT%H%M%S')}")

    client.create_schedule(
        Name=name,
        GroupName=args.group,
        ScheduleExpression=f"at({run_at.strftime('%Y-%m-%dT%H:%M:%S')})",
        ScheduleExpressionTimezone="UTC",
        Description="One-time catch-up after a deployment. Deletes itself.",
        State="ENABLED",
        ActionAfterCompletion="DELETE",
        FlexibleTimeWindow={"Mode": "OFF"},
        Target={
            "Arn": args.catchup_arn,
            "RoleArn": args.role_arn,
            "Input": json.dumps({"lookbackHours": args.catchup_lookback_hours}),
            "RetryPolicy": {"MaximumRetryAttempts": 2},
        },
    )
    return name


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Import a crontab into Amazon EventBridge Scheduler.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--crontab", help="path to a crontab file, or - for stdin")
    source.add_argument("--schedule-json", help="path to a schedule.json file")

    parser.add_argument("--dispatcher-arn", required=True,
                        help="DispatcherFunctionArn stack output")
    parser.add_argument("--role-arn", required=True,
                        help="SchedulerInvokeRoleArn stack output")
    parser.add_argument("--group", required=True,
                        help="ScheduleGroupName stack output")
    parser.add_argument("--dlq-arn", help="ScheduleDeadLetterQueueArn stack output")
    parser.add_argument("--timezone", default="UTC",
                        help="IANA time zone the cron fields are read in "
                             "(default: UTC). A crontab inherits the host "
                             "time zone; a schedule must state it.")
    parser.add_argument("--region", help="AWS Region (default: from profile)")
    parser.add_argument("--profile", help="AWS profile")
    parser.add_argument("--only", action="append", metavar="JOB",
                        help="import only this job; repeatable, for migrating "
                             "one job at a time")
    parser.add_argument("--disabled", action="store_true",
                        help="create schedules DISABLED, to enable one by one")
    parser.add_argument("--retry-attempts", type=int, default=3)
    parser.add_argument("--max-event-age", type=int, default=3600)
    parser.add_argument("--dry-run", action="store_true",
                        help="print the plan and exit without calling AWS")

    parser.add_argument("--schedule-catchup", action="store_true",
                        help="also create a one-time schedule that runs the "
                             "catch-up function (needs --catchup-arn)")
    parser.add_argument("--catchup-arn", help="CatchUpFunctionArn stack output")
    parser.add_argument("--catchup-delay-minutes", type=int, default=2)
    parser.add_argument("--catchup-lookback-hours", type=int, default=24)
    return parser


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)

    if args.schedule_catchup and not args.catchup_arn:
        print("error: --schedule-catchup needs --catchup-arn", file=sys.stderr)
        return 2

    if args.crontab:
        text = sys.stdin.read() if args.crontab == "-" else open(
            args.crontab, encoding="utf-8").read()
        entries, problems = parse_crontab(text)
    else:
        with open(args.schedule_json, encoding="utf-8") as handle:
            entries, problems, file_timezone = parse_schedule_json(handle.read())
        # An explicit --timezone wins; otherwise the file may set it.
        if file_timezone and args.timezone == "UTC":
            args.timezone = file_timezone

    if args.only:
        wanted = {sanitise_name(name) for name in args.only}
        entries = [entry for entry in entries if entry["name"] in wanted]

    duplicates = {
        entry["name"] for entry in entries
        if [e["name"] for e in entries].count(entry["name"]) > 1
    }
    if duplicates:
        print(f"error: duplicate job names {sorted(duplicates)}. Schedule names "
              f"must be unique; add a '# job: <name>' comment to separate them.",
              file=sys.stderr)
        return 1

    print(f"Time zone: {args.timezone}")
    print(f"{len(entries)} schedule(s) to import"
          f"{' (DISABLED)' if args.disabled else ''}:\n")
    for entry in entries:
        print(f"  {entry['name']:<32} {entry['cron']:<26} <- {entry['line']}")

    if problems:
        print(f"\n{len(problems)} line(s) refused:\n", file=sys.stderr)
        for problem in problems:
            print(f"  line {problem['lineNumber']}: {problem['line']}",
                  file=sys.stderr)
            print(f"    {problem['reason']}\n", file=sys.stderr)

    if args.dry_run:
        print("\nDry run: nothing was created.")
        return 1 if problems else 0

    try:
        import boto3
    except ImportError:
        print("error: creating schedules needs boto3 (pip install boto3). "
              "Re-run with --dry-run to check the conversion without it.",
              file=sys.stderr)
        return 2

    session = boto3.Session(profile_name=args.profile, region_name=args.region)
    client = session.client("scheduler")

    print()
    for entry in entries:
        action = put_schedule(client, entry, args)
        print(f"  {action}: {entry['name']}")

    if args.schedule_catchup:
        name = schedule_catchup(client, args)
        print(f"  created one-time catch-up schedule: {name}")

    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
