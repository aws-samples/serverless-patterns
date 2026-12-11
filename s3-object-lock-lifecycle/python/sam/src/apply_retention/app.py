"""Apply per-prefix Object Lock retention, and a legal hold on chosen prefixes.

A bucket's default retention is a single duration for the whole bucket, so it
cannot express "logs keep for a day, records for a month". The bucket default
here acts as a floor that Amazon S3 applies synchronously on PUT; this function
then extends the retain-until date to the period the object's prefix calls for.

Retention is only ever extended, never shortened. Shortening a governance-mode
retain-until date needs s3:BypassGovernanceRetention, which this function is
deliberately not granted.
"""

import json
import logging
import os
from datetime import datetime, timedelta, timezone

import boto3
from botocore.exceptions import ClientError

logger = logging.getLogger()
logger.setLevel(os.environ.get("LOG_LEVEL", "INFO"))

s3 = boto3.client("s3")

# {"logs/": 1, "records/": 30, "case-files/": 30}
PREFIX_RETENTION_DAYS = json.loads(os.environ.get("PREFIX_RETENTION_DAYS", "{}"))
# Comma-separated prefixes that also get a legal hold, e.g. "case-files/"
LEGAL_HOLD_PREFIXES = tuple(
    p.strip() for p in os.environ.get("LEGAL_HOLD_PREFIXES", "").split(",") if p.strip()
)
RETENTION_MODE = os.environ.get("RETENTION_MODE", "GOVERNANCE")

# GetObjectRetention and GetObjectLegalHold do not return an empty result when
# the object version carries no retention or no hold. Both raise this, as a 404.
_NOT_SET = "NoSuchObjectLockConfiguration"


def retention_days_for_key(key, mapping=None):
    """Return (prefix, days) for the longest prefix matching key, else None.

    Longest match wins so that a more specific prefix such as "records/tax/"
    can override a broader "records/" without depending on dict order.
    """
    mapping = PREFIX_RETENTION_DAYS if mapping is None else mapping
    best = None
    for prefix, days in mapping.items():
        if key.startswith(prefix) and (best is None or len(prefix) > len(best[0])):
            best = (prefix, int(days))
    return best


def wants_legal_hold(key, prefixes=None):
    """True when the key sits under a prefix configured for a legal hold."""
    prefixes = LEGAL_HOLD_PREFIXES if prefixes is None else prefixes
    return key.startswith(tuple(prefixes)) if prefixes else False


def retain_until(created_at, days):
    """Anchor the retain-until date to the object's creation time.

    Using the event time rather than "now" keeps the result identical when
    EventBridge or Lambda retries the same event, so the extend below becomes a
    no-op instead of pushing the date further out on every delivery.
    """
    return created_at + timedelta(days=days)


def parse_event_time(value):
    """Parse the event's RFC 3339 timestamp, e.g. 2026-11-12T00:00:00Z.

    The trailing "Z" is rewritten to "+00:00" because fromisoformat only began
    accepting "Z" in Python 3.11, and the tests for this function should run on
    older interpreters too.

    The result has to be timezone-aware: boto3 returns an aware datetime for
    RetainUntilDate, and comparing that to a naive one raises TypeError.
    """
    if value.endswith("Z"):
        value = value[:-1] + "+00:00"
    parsed = datetime.fromisoformat(value)
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _current_retain_until(bucket, key, version_kwargs):
    try:
        response = s3.get_object_retention(Bucket=bucket, Key=key, **version_kwargs)
    except ClientError as error:
        if error.response["Error"]["Code"] == _NOT_SET:
            return None
        raise
    return response["Retention"].get("RetainUntilDate")


def _legal_hold_is_on(bucket, key, version_kwargs):
    try:
        response = s3.get_object_legal_hold(Bucket=bucket, Key=key, **version_kwargs)
    except ClientError as error:
        if error.response["Error"]["Code"] == _NOT_SET:
            return False
        raise
    return response["LegalHold"]["Status"] == "ON"


def handler(event, context):
    detail = event["detail"]
    bucket = detail["bucket"]["name"]
    key = detail["object"]["key"]

    # The bucket is versioned, so S3 sends a version-id. Guard anyway: without
    # one, S3 applies the call to the current version.
    version_id = detail["object"].get("version-id")
    version_kwargs = {"VersionId": version_id} if version_id else {}

    created_at = parse_event_time(event["time"])

    result = {"key": key, "versionId": version_id, "retention": "unmatched"}

    match = retention_days_for_key(key)
    if match is None:
        # No rule for this prefix. The object keeps the bucket default retention,
        # which is why that default exists.
        logger.info("No prefix rule for %s, leaving the bucket default in place", key)
    else:
        prefix, days = match
        wanted = retain_until(created_at, days)
        existing = _current_retain_until(bucket, key, version_kwargs)
        result.update({"prefix": prefix, "days": days, "retainUntil": wanted.isoformat()})

        if existing is not None and existing >= wanted:
            # Already at or beyond the target, including on a duplicate delivery.
            result["retention"] = "already-covered"
            logger.info("%s already retained until %s", key, existing.isoformat())
        else:
            s3.put_object_retention(
                Bucket=bucket,
                Key=key,
                Retention={"Mode": RETENTION_MODE, "RetainUntilDate": wanted},
                **version_kwargs,
            )
            result["retention"] = "extended"
            logger.info(
                "Retention on %s extended to %s (%s, %s days)",
                key,
                wanted.isoformat(),
                RETENTION_MODE,
                days,
            )

    if wants_legal_hold(key):
        if _legal_hold_is_on(bucket, key, version_kwargs):
            result["legalHold"] = "already-on"
        else:
            s3.put_object_legal_hold(
                Bucket=bucket, Key=key, LegalHold={"Status": "ON"}, **version_kwargs
            )
            result["legalHold"] = "applied"
            logger.info("Legal hold placed on %s", key)
    else:
        result["legalHold"] = "not-required"

    return result
