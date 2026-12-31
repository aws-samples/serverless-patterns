"""Unit tests for the verdict logic and the version handling.

These cover the decisions made before any AWS call, so they need no credentials:

    cd s3-guardduty-quarantine/python/sam && python3 -m unittest discover -s tests -v
"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "promote"))

import app  # noqa: E402

# The five scan result values GuardDuty documents.
ALL_VERDICTS = [
    "NO_THREATS_FOUND",
    "THREATS_FOUND",
    "UNSUPPORTED",
    "ACCESS_DENIED",
    "FAILED",
]


class IsClean(unittest.TestCase):
    def test_only_no_threats_found_on_a_completed_scan_clears(self):
        self.assertTrue(app.is_clean("COMPLETED", "NO_THREATS_FOUND"))

    def test_every_other_verdict_is_held(self):
        # UNSUPPORTED, ACCESS_DENIED and FAILED mean the object was never
        # cleared, which is not the same as being clean. Treating any of them
        # as clean would promote an unscanned file.
        for verdict in ALL_VERDICTS:
            if verdict == "NO_THREATS_FOUND":
                continue
            self.assertFalse(app.is_clean("COMPLETED", verdict), verdict)

    def test_a_clean_verdict_on_a_non_completed_scan_is_held(self):
        # Belt and braces: the verdict is only meaningful for a COMPLETED scan.
        for status in ("SKIPPED", "FAILED", "RUNNING", None, ""):
            self.assertFalse(app.is_clean(status, "NO_THREATS_FOUND"), repr(status))

    def test_missing_fields_are_held(self):
        self.assertFalse(app.is_clean(None, None))
        self.assertFalse(app.is_clean("", ""))

    def test_values_are_matched_exactly(self):
        # No case-insensitive or partial matching, which could let a future
        # value such as NO_THREATS_FOUND_BUT_SKIPPED through.
        for verdict in ("no_threats_found", "No_Threats_Found", "NO_THREATS_FOUND_X"):
            self.assertFalse(app.is_clean("COMPLETED", verdict), verdict)
        for status in ("completed", "Completed"):
            self.assertFalse(app.is_clean(status, "NO_THREATS_FOUND"), status)


class VersionHandling(unittest.TestCase):
    def test_a_real_version_is_passed_through(self):
        self.assertEqual(
            app.version_kwargs("d41d8cd98f00b204e98"),
            {"VersionId": "d41d8cd98f00b204e98"},
        )

    def test_the_literal_null_version_is_dropped(self):
        # S3 reports the version of an object in an unversioned bucket as the
        # string "null", which cannot be passed back as a VersionId.
        self.assertEqual(app.version_kwargs("null"), {})

    def test_absent_version_is_dropped(self):
        for value in (None, ""):
            self.assertEqual(app.version_kwargs(value), {})

    def test_copy_source_is_version_qualified(self):
        # Promoting by key alone could copy a version GuardDuty never scanned.
        self.assertEqual(
            app.copy_source("quarantine", "a/b.txt", "v1"),
            {"Bucket": "quarantine", "Key": "a/b.txt", "VersionId": "v1"},
        )

    def test_copy_source_without_a_version(self):
        self.assertEqual(
            app.copy_source("quarantine", "a/b.txt", "null"),
            {"Bucket": "quarantine", "Key": "a/b.txt"},
        )

    def test_copy_source_keeps_the_key_verbatim(self):
        # Keys with spaces and unicode must not be altered or encoded.
        for key in ("my file.txt", "reports/2026 Q1.csv", "naïve.txt", "a+b.txt"):
            self.assertEqual(app.copy_source("b", key, "v1")["Key"], key)


def detail(verdict="NO_THREATS_FOUND", threats=None, reasons=None, scan="COMPLETED"):
    return {
        "scanStatus": scan,
        "resourceType": "S3_OBJECT",
        "s3ObjectDetails": {"bucketName": "q", "objectKey": "k", "eTag": "abc"},
        "scanResultDetails": {
            "scanResultStatus": verdict,
            "threats": threats,
            "statusReasons": reasons,
        },
    }


class BuildAuditUpdate(unittest.TestCase):
    """The ADD clause has to come last, or DynamoDB rejects the expression.

    This is a regression test. The first version appended the optional
    attributes after "ADD deliveries :one", which DynamoDB answered with
    'Invalid UpdateExpression: Syntax error; token: "=", near: "threats ="'.
    Only a THREATS_FOUND verdict reached that branch, so the clean path passed.
    """

    def assert_well_formed(self, expression):
        self.assertTrue(expression.startswith("SET "), expression)
        self.assertEqual(expression.count(" ADD "), 1, expression)
        set_clause, add_clause = expression.split(" ADD ", 1)
        # No assignment may appear in the ADD clause.
        self.assertNotIn("=", add_clause, expression)
        # The SET clause must not be left dangling on a comma.
        self.assertFalse(set_clause.rstrip().endswith(","), expression)
        self.assertEqual(add_clause, "deliveries :one", expression)

    def test_clean_verdict_expression_is_well_formed(self):
        expression, _ = app.build_audit_update(detail(), promoted=True)
        self.assert_well_formed(expression)

    def test_threats_found_expression_is_well_formed(self):
        expression, values = app.build_audit_update(
            detail("THREATS_FOUND", threats=[{"name": "EICAR-Test-File"}]),
            promoted=False,
        )
        self.assert_well_formed(expression)
        self.assertIn("threats = :threats", expression.split(" ADD ")[0])
        self.assertEqual(values[":threats"], {"SS": ["EICAR-Test-File"]})

    def test_skipped_with_status_reasons_is_well_formed(self):
        expression, values = app.build_audit_update(
            detail("UNSUPPORTED", reasons=["PASSWORD_PROTECTED_FILE"], scan="SKIPPED"),
            promoted=False,
        )
        self.assert_well_formed(expression)
        self.assertEqual(values[":reasons"], {"SS": ["PASSWORD_PROTECTED_FILE"]})

    def test_both_optional_attributes_together(self):
        expression, _ = app.build_audit_update(
            detail("THREATS_FOUND", threats=["a"], reasons=["b"]), promoted=False
        )
        self.assert_well_formed(expression)

    def test_every_documented_verdict_builds_a_valid_expression(self):
        for verdict in ALL_VERDICTS:
            expression, _ = app.build_audit_update(detail(verdict), promoted=False)
            self.assert_well_formed(expression)

    def test_null_threats_and_reasons_are_omitted(self):
        # GuardDuty sends these as JSON null on a clean result.
        expression, values = app.build_audit_update(detail(), promoted=True)
        self.assertNotIn("threats", expression)
        self.assertNotIn(":threats", values)
        self.assertNotIn("statusReasons", expression)

    def test_empty_string_sets_are_omitted(self):
        # DynamoDB rejects an empty string set, so an empty list must not
        # produce an attribute at all.
        expression, values = app.build_audit_update(
            detail("THREATS_FOUND", threats=[], reasons=[]), promoted=False
        )
        self.assertNotIn(":threats", values)
        self.assertNotIn(":reasons", values)
        self.assert_well_formed(expression)

    def test_promoted_flag_is_a_boolean_attribute(self):
        _, values = app.build_audit_update(detail(), promoted=True)
        self.assertEqual(values[":promoted"], {"BOOL": True})
        _, values = app.build_audit_update(detail(), promoted=False)
        self.assertEqual(values[":promoted"], {"BOOL": False})

    def test_every_placeholder_used_is_supplied(self):
        for d in (
            detail(),
            detail("THREATS_FOUND", threats=["x"]),
            detail("UNSUPPORTED", reasons=["y"], scan="SKIPPED"),
        ):
            expression, values = app.build_audit_update(d, promoted=False)
            for token in expression.replace(",", " ").split():
                if token.startswith(":"):
                    self.assertIn(token, values, f"{token} missing for {expression}")


class ThreatNames(unittest.TestCase):
    def test_dict_threats_use_their_name(self):
        self.assertEqual(app.threat_names([{"name": "EICAR-Test-File"}]), ["EICAR-Test-File"])

    def test_plain_string_threats_are_kept(self):
        self.assertEqual(app.threat_names(["Trojan"]), ["Trojan"])

    def test_duplicates_collapse_and_order_is_stable(self):
        self.assertEqual(app.threat_names(["b", "a", "b"]), ["a", "b"])

    def test_none_and_empty_produce_nothing(self):
        self.assertEqual(app.threat_names(None), [])
        self.assertEqual(app.threat_names([]), [])


class AuditSortKey(unittest.TestCase):
    def test_a_real_version_is_the_sort_key(self):
        self.assertEqual(app.audit_sort_key("v1"), "v1")

    def test_unversioned_objects_still_get_a_sort_key(self):
        # DynamoDB rejects an empty string in a key attribute, so there has to
        # be a placeholder.
        for value in (None, "", "null"):
            self.assertEqual(app.audit_sort_key(value), "null")

    def test_sort_key_is_never_empty(self):
        for value in (None, "", "null", "v1"):
            self.assertTrue(app.audit_sort_key(value))


if __name__ == "__main__":
    unittest.main()
