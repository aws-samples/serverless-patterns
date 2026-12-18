"""Unit tests for the prefix matching and the retain-until date arithmetic.

These cover the decisions the function makes before it calls Amazon S3, so they
need no credentials and make no API calls:

    cd s3-object-lock-lifecycle/python/sam && python3 -m unittest discover -s tests -v
"""

import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "apply_retention"))

import app  # noqa: E402

MAPPING = {"logs/": 1, "records/": 30, "case-files/": 30}


class RetentionDaysForKey(unittest.TestCase):
    def test_matches_each_configured_prefix(self):
        self.assertEqual(app.retention_days_for_key("logs/app.log", MAPPING), ("logs/", 1))
        self.assertEqual(
            app.retention_days_for_key("records/2026/q1.csv", MAPPING), ("records/", 30)
        )
        self.assertEqual(
            app.retention_days_for_key("case-files/0001/brief.pdf", MAPPING),
            ("case-files/", 30),
        )

    def test_longest_prefix_wins_regardless_of_order(self):
        # A more specific prefix must beat the broader one it sits under, and the
        # result must not depend on which was declared first.
        specific_last = {"records/": 30, "records/tax/": 2555}
        specific_first = {"records/tax/": 2555, "records/": 30}
        for mapping in (specific_last, specific_first):
            self.assertEqual(
                app.retention_days_for_key("records/tax/2019.pdf", mapping),
                ("records/tax/", 2555),
            )

    def test_unmatched_key_returns_none(self):
        # Falls through to the bucket default rather than guessing a period.
        self.assertIsNone(app.retention_days_for_key("scratch/tmp.bin", MAPPING))
        self.assertIsNone(app.retention_days_for_key("", MAPPING))

    def test_prefix_is_not_matched_mid_key(self):
        # "logs/" must not match "archive/logs/x", which belongs to no rule.
        self.assertIsNone(app.retention_days_for_key("archive/logs/x", MAPPING))

    def test_a_key_equal_to_the_prefix_matches(self):
        # The zero-byte "folder" object S3 consoles create.
        self.assertEqual(app.retention_days_for_key("logs/", MAPPING), ("logs/", 1))

    def test_empty_mapping_matches_nothing(self):
        self.assertIsNone(app.retention_days_for_key("logs/app.log", {}))

    def test_days_are_coerced_to_int(self):
        # Environment values arrive as JSON; a quoted number must still work.
        self.assertEqual(app.retention_days_for_key("logs/a", {"logs/": "7"}), ("logs/", 7))


class WantsLegalHold(unittest.TestCase):
    def test_only_the_configured_prefix_is_held(self):
        prefixes = ("case-files/",)
        self.assertTrue(app.wants_legal_hold("case-files/0001/brief.pdf", prefixes))
        self.assertFalse(app.wants_legal_hold("records/2026/q1.csv", prefixes))

    def test_no_configured_prefixes_holds_nothing(self):
        # An empty tuple must not become str.startswith(()) which is always False,
        # nor accidentally match everything.
        self.assertFalse(app.wants_legal_hold("case-files/x", ()))

    def test_multiple_prefixes(self):
        prefixes = ("case-files/", "hold/")
        self.assertTrue(app.wants_legal_hold("hold/x", prefixes))
        self.assertTrue(app.wants_legal_hold("case-files/x", prefixes))
        self.assertFalse(app.wants_legal_hold("logs/x", prefixes))


class RetainUntil(unittest.TestCase):
    def test_adds_days_to_the_creation_time(self):
        created = datetime(2026, 3, 1, 12, 0, 0, tzinfo=timezone.utc)
        self.assertEqual(
            app.retain_until(created, 30),
            datetime(2026, 3, 31, 12, 0, 0, tzinfo=timezone.utc),
        )

    def test_is_stable_across_retries(self):
        # The same event delivered twice must produce the same date, so the
        # extend becomes a no-op instead of ratcheting the date forward.
        created = datetime(2026, 3, 1, 12, 0, 0, tzinfo=timezone.utc)
        self.assertEqual(app.retain_until(created, 30), app.retain_until(created, 30))

    def test_crosses_a_leap_day(self):
        created = datetime(2028, 2, 28, 0, 0, 0, tzinfo=timezone.utc)
        self.assertEqual(
            app.retain_until(created, 2),
            datetime(2028, 3, 1, 0, 0, 0, tzinfo=timezone.utc),
        )

    def test_result_keeps_utc(self):
        created = datetime(2026, 3, 1, 12, 0, 0, tzinfo=timezone.utc)
        self.assertEqual(app.retain_until(created, 1).tzinfo, timezone.utc)


class ParseEventTime(unittest.TestCase):
    """The handler reads event["time"], so the format EventBridge sends matters."""

    def test_parses_the_documented_eventbridge_format(self):
        self.assertEqual(
            app.parse_event_time("2026-11-12T00:00:00Z"),
            datetime(2026, 11, 12, 0, 0, 0, tzinfo=timezone.utc),
        )

    def test_accepts_fractional_seconds(self):
        self.assertEqual(
            app.parse_event_time("2026-11-12T00:00:00.123Z"),
            datetime(2026, 11, 12, 0, 0, 0, 123000, tzinfo=timezone.utc),
        )

    def test_accepts_a_numeric_offset(self):
        self.assertEqual(
            app.parse_event_time("2026-11-12T00:00:00+00:00"),
            datetime(2026, 11, 12, 0, 0, 0, tzinfo=timezone.utc),
        )

    def test_result_is_always_timezone_aware(self):
        # boto3 returns an aware datetime for RetainUntilDate. Comparing it to a
        # naive one raises TypeError, so a naive input must still come back aware.
        for value in ("2026-11-12T00:00:00Z", "2026-11-12T00:00:00"):
            self.assertIsNotNone(app.parse_event_time(value).tzinfo)

    def test_parsed_time_compares_against_a_boto3_style_datetime(self):
        # The exact comparison the handler makes between the wanted date and the
        # date Amazon S3 returns. This raises TypeError if awareness is lost.
        wanted = app.retain_until(app.parse_event_time("2026-11-12T00:00:00Z"), 30)
        from_s3 = datetime(2026, 12, 13, 0, 0, 0, tzinfo=timezone.utc)
        self.assertTrue(from_s3 >= wanted)


if __name__ == "__main__":
    unittest.main()
