# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Decide whether a six-field EventBridge Scheduler cron expression fires at a
given minute, and list the minutes it fired between two instants.

This exists so the catch-up function can answer "which windows did this job
miss?" without a third-party cron library. It walks candidate minutes and tests
each one, which is fast enough for the lookback a deployment gap needs and keeps
the pattern's dependencies to what the Lambda runtime already ships.

Day-of-week follows EventBridge Scheduler, not cron: 1 is Sunday and 7 is
Saturday. The L, W and # wildcards are not supported here; a schedule using one
is reported rather than guessed at.
"""

import datetime as dt
import re

DAY_NAMES = {name: index + 1 for index, name in enumerate(
    ("SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"))}
MONTH_NAMES = {name: index + 1 for index, name in enumerate(
    ("JAN", "FEB", "MAR", "APR", "MAY", "JUN",
     "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"))}

CRON_RE = re.compile(r"^cron\((.+)\)$", re.IGNORECASE)

# Wildcards this matcher deliberately does not implement.
UNSUPPORTED_RE = re.compile(r"[LW#]", re.IGNORECASE)


class UnsupportedExpression(ValueError):
    """The expression uses syntax this matcher will not guess at."""


def _to_number(token: str, names: dict) -> int:
    token = token.strip().upper()
    if token in names:
        return names[token]
    if not token.lstrip("-").isdigit():
        raise UnsupportedExpression(f"cannot read {token!r} as a number")
    return int(token)


def _field_matches(field: str, value: int, bounds: tuple, names: dict) -> bool:
    """True if `value` satisfies one cron field."""
    field = field.strip()
    if field in ("*", "?"):
        return True

    low_bound, high_bound = bounds
    for token in field.split(","):
        base, separator, step_text = token.partition("/")
        step = int(step_text) if separator and step_text else 1
        base = base.strip()

        if base in ("*", "?", ""):
            low, high = low_bound, high_bound
        elif "-" in base.lstrip("-"):
            start_text, _, end_text = base.partition("-")
            low = _to_number(start_text, names)
            high = _to_number(end_text, names)
        else:
            low = high = _to_number(base, names)

        if not low <= value <= high:
            continue
        if step == 1 or (value - low) % step == 0:
            return True

    return False


def _scheduler_day_of_week(moment: dt.datetime) -> int:
    """Convert a datetime to Scheduler's day-of-week, where Sunday is 1."""
    # isoweekday(): Monday 1 .. Sunday 7. Scheduler: Sunday 1 .. Saturday 7.
    return (moment.isoweekday() % 7) + 1


def parse(expression: str) -> list:
    """Split `cron(...)` into its six fields."""
    match = CRON_RE.match(expression.strip())
    if not match:
        raise UnsupportedExpression(
            f"{expression!r} is not a cron(...) expression; rate() and at() "
            "schedules have no fixed windows to replay"
        )
    if UNSUPPORTED_RE.search(match.group(1)):
        raise UnsupportedExpression(
            f"{expression!r} uses an L, W or # wildcard, which this matcher "
            "does not evaluate. Replay this job's windows by hand."
        )
    fields = match.group(1).split()
    if len(fields) != 6:
        raise UnsupportedExpression(
            f"expected 6 fields in {expression!r}, found {len(fields)}"
        )
    return fields


def matches(expression: str, moment: dt.datetime) -> bool:
    """True if a schedule with this expression fires at `moment`.

    `moment` is interpreted in whatever time zone it carries, so pass a
    datetime already localised to the schedule's ScheduleExpressionTimezone.
    """
    minutes, hours, day_of_month, month, day_of_week, year = parse(expression)

    return (
        _field_matches(minutes, moment.minute, (0, 59), {})
        and _field_matches(hours, moment.hour, (0, 23), {})
        and _field_matches(day_of_month, moment.day, (1, 31), {})
        and _field_matches(month, moment.month, (1, 12), MONTH_NAMES)
        and _field_matches(
            day_of_week, _scheduler_day_of_week(moment), (1, 7), DAY_NAMES)
        and _field_matches(year, moment.year, (1970, 2199), {})
    )


def occurrences(expression: str, start: dt.datetime, end: dt.datetime,
                limit: int = 500) -> list:
    """Every minute in (start, end] at which the schedule fires.

    `start` is exclusive so the last completed window is not replayed, and `end`
    is inclusive. Both must be timezone-aware and in the schedule's time zone.
    Stops at `limit` to bound a long gap.
    """
    if start.tzinfo is None or end.tzinfo is None:
        raise ValueError("start and end must be timezone-aware")

    # Round up to the next whole minute after `start`.
    cursor = (start + dt.timedelta(minutes=1)).replace(second=0, microsecond=0)
    found = []
    while cursor <= end and len(found) < limit:
        if matches(expression, cursor):
            found.append(cursor)
        cursor += dt.timedelta(minutes=1)
    return found
