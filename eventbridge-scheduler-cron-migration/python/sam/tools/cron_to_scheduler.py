# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Convert a 5-field crontab expression into an EventBridge Scheduler cron expression.

A crontab line and an EventBridge Scheduler cron expression look alike, which is
exactly why a copy-and-paste migration goes wrong. The four differences that
matter, all from the EventBridge Scheduler User Guide "Schedule types" page:

1. Field count. crontab has five fields; Scheduler has six and the extra one is
   `year`:  cron(minutes hours day-of-month month day-of-week year)

2. Day-of-week numbering. crontab uses 0-6 for Sunday-Saturday and also accepts
   7 for Sunday. Scheduler uses 1-7 for SUN-SAT, so every numeric day-of-week
   shifts by one. Copying `0 0 * * 1` across unchanged moves a Monday job to
   Sunday. Three-letter names (MON, FRI) mean the same thing in both and are
   passed through untouched.

3. `*` cannot appear in both day-of-month and day-of-week. The guide: "You can't
   use * in both the Day-of-month and Day-of-week fields. If you use it in one,
   you must use ? in the other." Plain `* * * * *` is therefore not a valid
   Scheduler expression.

4. When a crontab restricts both day-of-month and day-of-week, the two are ORed
   ("1 * 1" means the 1st of the month OR every Monday). Scheduler has no way to
   express that, so this module refuses the line instead of silently shipping a
   schedule that fires on the wrong days.

`@reboot` has no Scheduler equivalent and is refused for the same reason.
"""

# crontab shorthand, expanded to the equivalent 5-field line before conversion.
# `@reboot` is deliberately absent: see UnsupportedCronError below.
MACROS = {
    "@yearly": "0 0 1 1 *",
    "@annually": "0 0 1 1 *",
    "@monthly": "0 0 1 * *",
    "@weekly": "0 0 * * 0",
    "@daily": "0 0 * * *",
    "@midnight": "0 0 * * *",
    "@hourly": "0 * * * *",
}

DAY_NAMES = ("SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT")
MONTH_NAMES = ("JAN", "FEB", "MAR", "APR", "MAY", "JUN",
               "JUL", "AUG", "SEP", "OCT", "NOV", "DEC")


class UnsupportedCronError(ValueError):
    """A crontab line that EventBridge Scheduler cannot express faithfully.

    Raised rather than returning an approximation: a schedule that fires on the
    wrong days is worse than a migration that stops and tells you why.
    """


def _shift_day_of_week(value: int) -> int:
    """Map a crontab day-of-week number onto Scheduler's 1-7 (SUN-SAT).

    crontab: 0=Sun .. 6=Sat, and 7 is also Sun.
    Scheduler: 1=Sun .. 7=Sat.
    The modulo collapses crontab's duplicate Sunday (0 and 7) onto 1.
    """
    if not 0 <= value <= 7:
        raise UnsupportedCronError(
            f"day-of-week {value} is out of range; crontab allows 0-7"
        )
    return (value % 7) + 1


def _convert_day_of_week_token(token: str) -> str:
    """Convert one day-of-week token, preserving ranges, steps and names."""
    # Steps: "*/2", "1/2". Scheduler counts from SUN just as crontab counts from
    # day 0, so a `*` base needs no shift; an explicit base does.
    if "/" in token:
        base, _, step = token.partition("/")
        return f"{_convert_day_of_week_token(base) if base != '*' else '*'}/{step}"

    # Ranges: "1-5" -> "2-6". Names ("MON-FRI") pass through.
    if "-" in token and not token.startswith("-"):
        start, _, end = token.partition("-")
        return f"{_convert_day_of_week_token(start)}-{_convert_day_of_week_token(end)}"

    if token == "*":
        return "*"

    # Names already agree between crontab and Scheduler. `L` and `#` are
    # Scheduler-only and are passed through for hand-written schedule.json input.
    if not token.lstrip("-").isdigit():
        return token.upper() if token.upper() in DAY_NAMES else token

    return str(_shift_day_of_week(int(token)))


def _convert_day_of_week(field: str) -> str:
    return ",".join(_convert_day_of_week_token(t) for t in field.split(","))


def _check_numeric_range(field: str, low: int, high: int, name: str,
                         names: tuple = ()) -> None:
    """Reject out-of-range literals so a bad line fails here, not in the API call."""
    for token in field.split(","):
        # Strip a step suffix, then check each end of any range.
        base = token.partition("/")[0]
        if base in ("*", "?", ""):
            continue
        for part in base.split("-"):
            part = part.strip().upper()
            if not part or part in names:
                continue
            # Scheduler-only wildcards in day-of-month (L, W, 3W).
            if name == "day-of-month" and part.rstrip("W") in ("L", ""):
                continue
            if name == "day-of-month" and part.endswith("W"):
                part = part[:-1]
            if not part.isdigit():
                raise UnsupportedCronError(
                    f"{name} field {field!r} contains {part!r}, which is not a number"
                )
            if not low <= int(part) <= high:
                raise UnsupportedCronError(
                    f"{name} value {part} is out of range ({low}-{high})"
                )


def to_scheduler_expression(crontab_line: str) -> str:
    """Return the `cron(...)` expression equivalent to a crontab line.

    >>> to_scheduler_expression("30 8 * * *")
    'cron(30 8 * * ? *)'
    >>> to_scheduler_expression("0 0 * * 1")   # Monday stays Monday
    'cron(0 0 ? * 2 *)'

    Raises UnsupportedCronError when Scheduler cannot express the line.
    """
    line = crontab_line.strip()
    if not line:
        raise UnsupportedCronError("empty schedule expression")

    if line.startswith("@"):
        macro = line.lower()
        if macro == "@reboot":
            raise UnsupportedCronError(
                "@reboot has no EventBridge Scheduler equivalent: there is no "
                "instance to boot. Trigger this work from the deployment itself, "
                "or from the catch-up function if it must run once after a deploy."
            )
        if macro not in MACROS:
            raise UnsupportedCronError(f"unknown crontab macro {line!r}")
        line = MACROS[macro]

    fields = line.split()
    if len(fields) != 5:
        raise UnsupportedCronError(
            f"expected 5 crontab fields, got {len(fields)}: {crontab_line!r}. "
            "Strip any user column or command before converting."
        )

    minutes, hours, day_of_month, month, day_of_week = fields

    _check_numeric_range(minutes, 0, 59, "minute")
    _check_numeric_range(hours, 0, 23, "hour")
    _check_numeric_range(day_of_month, 1, 31, "day-of-month")
    _check_numeric_range(month, 1, 12, "month", MONTH_NAMES)
    _check_numeric_range(day_of_week, 0, 7, "day-of-week", DAY_NAMES)

    dom_is_wildcard = day_of_month == "*"
    dow_is_wildcard = day_of_week == "*"

    # Scheduler needs `?` in exactly one of the two day fields.
    if dow_is_wildcard:
        # Covers "* * * * *" and any day-of-month schedule: "0 0 1 * *".
        day_of_week_out = "?"
        day_of_month_out = day_of_month
    elif dom_is_wildcard:
        # A weekday schedule: "0 0 * * 1-5".
        day_of_month_out = "?"
        day_of_week_out = _convert_day_of_week(day_of_week)
    else:
        raise UnsupportedCronError(
            f"crontab line {crontab_line!r} restricts both day-of-month "
            f"({day_of_month}) and day-of-week ({day_of_week}). cron treats these "
            "as OR (either may match); EventBridge Scheduler cannot express that. "
            "Split it into two schedules, one per day field."
        )

    return (
        f"cron({minutes} {hours} {day_of_month_out} {month} {day_of_week_out} *)"
    )
