# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Known-answer tests for the crontab to EventBridge Scheduler converter.

Run from this folder:  python3 -m unittest -v test_cron_to_scheduler
"""

import unittest

from cron_to_scheduler import UnsupportedCronError, to_scheduler_expression

# (crontab line, expected Scheduler expression, what it is testing)
CASES = [
    # --- the `*` in both day fields rule -------------------------------------
    ("* * * * *", "cron(* * * * ? *)", "every minute: day-of-week becomes ?"),
    ("0 0 * * *", "cron(0 0 * * ? *)", "midnight daily"),
    ("30 8 * * *", "cron(30 8 * * ? *)", "08:30 daily"),

    # --- day-of-week shift, the bug this module exists to prevent ------------
    ("0 0 * * 0", "cron(0 0 ? * 1 *)", "crontab Sunday 0 -> Scheduler 1"),
    ("0 0 * * 7", "cron(0 0 ? * 1 *)", "crontab also allows 7 for Sunday"),
    ("0 0 * * 1", "cron(0 0 ? * 2 *)", "Monday 1 -> 2"),
    ("0 0 * * 6", "cron(0 0 ? * 7 *)", "Saturday 6 -> 7"),
    ("15 10 * * 5", "cron(15 10 ? * 6 *)", "Friday 5 -> 6"),
    ("0 0 * * 1-5", "cron(0 0 ? * 2-6 *)", "weekday range shifts both ends"),
    ("0 0 * * 0,6", "cron(0 0 ? * 1,7 *)", "weekend list shifts each item"),
    ("0 0 * * MON-FRI", "cron(0 0 ? * MON-FRI *)", "names mean the same in both"),
    ("0 0 * * mon", "cron(0 0 ? * MON *)", "lowercase name is upper-cased"),

    # --- day-of-month schedules ---------------------------------------------
    ("0 0 1 * *", "cron(0 0 1 * ? *)", "first of the month"),
    ("0 0 1,15 * *", "cron(0 0 1,15 * ? *)", "two days of the month"),
    ("0 0 1 1 *", "cron(0 0 1 1 ? *)", "1 January"),
    ("0 0 * JAN *", "cron(0 0 * JAN ? *)", "month name passes through"),

    # --- steps and lists ----------------------------------------------------
    ("*/15 * * * *", "cron(*/15 * * * ? *)", "every 15 minutes"),
    ("0 */4 * * *", "cron(0 */4 * * ? *)", "every 4 hours"),
    ("0 9,17 * * *", "cron(0 9,17 * * ? *)", "twice a day"),
    # Both count every Nth day starting at Sunday, so a `*` base needs no shift:
    # crontab 0,2,4,6 and Scheduler 1,3,5,7 are the same four days.
    ("0 0 * * */2", "cron(0 0 ? * */2 *)", "step on a * base is unshifted"),

    # --- macros -------------------------------------------------------------
    ("@hourly", "cron(0 * * * ? *)", "@hourly"),
    ("@daily", "cron(0 0 * * ? *)", "@daily"),
    ("@midnight", "cron(0 0 * * ? *)", "@midnight is @daily"),
    ("@weekly", "cron(0 0 ? * 1 *)", "@weekly is Sunday, shifted to 1"),
    ("@monthly", "cron(0 0 1 * ? *)", "@monthly"),
    ("@yearly", "cron(0 0 1 1 ? *)", "@yearly"),
    ("@annually", "cron(0 0 1 1 ? *)", "@annually is @yearly"),

    # --- whitespace ---------------------------------------------------------
    ("  0   0  *  *  *  ", "cron(0 0 * * ? *)", "extra whitespace is tolerated"),
]

# (crontab line, substring expected in the error, why it is refused)
REJECTED = [
    ("@reboot", "no EventBridge Scheduler equivalent", "nothing boots"),
    ("0 0 1 * 1", "OR", "cron ORs the two day fields; Scheduler cannot"),
    ("0 0 15 * MON", "OR", "same OR problem with a day name"),
    ("60 0 * * *", "minute value 60", "minute out of range"),
    ("0 24 * * *", "hour value 24", "hour out of range"),
    ("0 0 32 * *", "day-of-month value 32", "day-of-month out of range"),
    ("0 0 * 13 *", "month value 13", "month out of range"),
    ("0 0 * * 8", "day-of-week value 8", "day-of-week out of range"),
    ("* * * *", "expected 5 crontab fields", "four fields"),
    ("0 0 * * * extra", "expected 5 crontab fields", "command column left on"),
    ("", "empty", "empty line"),
    ("@hourlyish", "unknown crontab macro", "macro typo"),
]


class TestConversion(unittest.TestCase):
    def test_known_answers(self):
        for line, expected, reason in CASES:
            with self.subTest(crontab=line, reason=reason):
                self.assertEqual(to_scheduler_expression(line), expected)

    def test_always_six_fields(self):
        """Scheduler requires six fields; crontab supplies five."""
        for line, _, reason in CASES:
            with self.subTest(crontab=line, reason=reason):
                inner = to_scheduler_expression(line)[len("cron("):-1]
                self.assertEqual(len(inner.split()), 6, inner)

    def test_exactly_one_question_mark(self):
        """`?` must appear in exactly one of the two day fields."""
        for line, _, reason in CASES:
            with self.subTest(crontab=line, reason=reason):
                inner = to_scheduler_expression(line)[len("cron("):-1]
                _, _, dom, _, dow, _ = inner.split()
                self.assertEqual(
                    [dom, dow].count("?"), 1,
                    f"day-of-month={dom} day-of-week={dow}",
                )
                self.assertFalse(
                    dom == "*" and dow == "*",
                    "`*` is not allowed in both day fields",
                )


class TestRejections(unittest.TestCase):
    def test_refused_with_a_useful_message(self):
        for line, fragment, reason in REJECTED:
            with self.subTest(crontab=line, reason=reason):
                with self.assertRaises(UnsupportedCronError) as caught:
                    to_scheduler_expression(line)
                self.assertIn(fragment, str(caught.exception))


class TestDayOfWeekRoundTrip(unittest.TestCase):
    """Every crontab day number must land on the same real weekday."""

    def test_all_seven_days(self):
        # crontab number -> the Scheduler number for the same weekday
        expected = {0: 1, 1: 2, 2: 3, 3: 4, 4: 5, 5: 6, 6: 7, 7: 1}
        for crontab_day, scheduler_day in expected.items():
            with self.subTest(crontab_day=crontab_day):
                self.assertEqual(
                    to_scheduler_expression(f"0 0 * * {crontab_day}"),
                    f"cron(0 0 ? * {scheduler_day} *)",
                )

    def test_numeric_and_named_days_agree(self):
        """`0 0 * * 3` and `0 0 * * WED` must select the same day."""
        numeric = to_scheduler_expression("0 0 * * 3")
        named = to_scheduler_expression("0 0 * * WED")
        self.assertEqual(numeric, "cron(0 0 ? * 4 *)")
        self.assertEqual(named, "cron(0 0 ? * WED *)")
        # Scheduler: 1=SUN, so 4=WED. Same day by two spellings.


if __name__ == "__main__":
    unittest.main(verbosity=2)
