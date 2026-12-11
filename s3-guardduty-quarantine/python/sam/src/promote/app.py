"""Promote a scanned object out of quarantine, and record every verdict.

Amazon GuardDuty Malware Protection for S3 scans each new object in the
quarantine bucket and publishes the result to EventBridge. A clean object is
copied to the clean bucket and removed from quarantine. Anything else stays
where it is, because an object that could not be cleared is evidence.

Two properties of the scan result drive the design:

  * The event names the exact object *version* that was scanned. Promoting by
    key alone would copy whatever is current at the time the function runs,
    which is not necessarily the bytes GuardDuty read. Every call here is
    version-qualified.
  * GuardDuty delivers at least once, so the same result can arrive more than
    once. The copy and the delete are both idempotent, and the audit record
    counts deliveries rather than assuming there was one.
"""

import logging
import os
from datetime import datetime, timezone

import boto3
from botocore.exceptions import ClientError

logger = logging.getLogger()
logger.setLevel(os.environ.get("LOG_LEVEL", "INFO"))

s3 = boto3.client("s3")
dynamodb = boto3.client("dynamodb")

CLEAN_BUCKET = os.environ.get("CLEAN_BUCKET", "")
AUDIT_TABLE = os.environ.get("AUDIT_TABLE", "")
SCAN_STATUS_TAG = "GuardDutyMalwareScanStatus"

# A verdict of NO_THREATS_FOUND on a COMPLETED scan is the only combination
# that clears an object. THREATS_FOUND is malicious; UNSUPPORTED, ACCESS_DENIED
# and FAILED all mean "not scanned", which is not the same as "clean".
CLEAN_VERDICT = "NO_THREATS_FOUND"
COMPLETED = "COMPLETED"

# S3 reports a missing object or version in several ways depending on the call.
_MISSING = ("NoSuchKey", "NoSuchVersion", "404", "NotFound")


def is_clean(scan_status, verdict):
    """Only a completed scan that found nothing clears an object."""
    return scan_status == COMPLETED and verdict == CLEAN_VERDICT


def version_kwargs(version_id):
    """Version-qualify a call, unless the bucket is unversioned.

    S3 reports the version of an object in an unversioned bucket as the literal
    string "null", which is not a version id you can pass back.
    """
    if version_id and version_id != "null":
        return {"VersionId": version_id}
    return {}


def copy_source(bucket, key, version_id):
    source = {"Bucket": bucket, "Key": key}
    if version_id and version_id != "null":
        source["VersionId"] = version_id
    return source


def audit_sort_key(version_id):
    """Unversioned objects still need a sort key value."""
    return version_id if version_id and version_id != "null" else "null"


def is_in_clean_bucket(key):
    """Whether the clean bucket already holds this key.

    Only reached when the quarantine copy has gone, to tell "an earlier
    delivery promoted it" apart from "it disappeared without being promoted".
    """
    try:
        s3.head_object(Bucket=CLEAN_BUCKET, Key=key)
        return True
    except ClientError as error:
        if error.response["Error"]["Code"] in _MISSING:
            return False
        raise


def promote(bucket, key, version_id, verdict):
    """Copy the scanned version to the clean bucket, then drop it from quarantine.

    Returns (in_clean_bucket, copied_now). The first says where the object
    ended up, which is what the audit records; the second says whether this
    particular delivery did the work.
    """
    try:
        s3.copy_object(
            Bucket=CLEAN_BUCKET,
            Key=key,
            CopySource=copy_source(bucket, key, version_id),
            MetadataDirective="COPY",
            # Set the verdict explicitly rather than copying tags. GuardDuty
            # writes its tag around the same time it publishes this event, so
            # copying tags can race and produce an untagged clean object.
            Tagging=f"{SCAN_STATUS_TAG}={verdict}",
            TaggingDirective="REPLACE",
        )
    except ClientError as error:
        if error.response["Error"]["Code"] in _MISSING:
            # The scanned version is gone from quarantine. Usually that means an
            # earlier delivery of this same result already promoted it, but the
            # audit must not claim a promotion that never happened, so confirm.
            already = is_in_clean_bucket(key)
            logger.info(
                "%s is no longer in quarantine; in the clean bucket: %s", key, already
            )
            return already, False
        raise

    # Safe to remove only now that the copy exists. Deleting a version that is
    # already gone succeeds, so a repeat delivery is harmless.
    s3.delete_object(Bucket=bucket, Key=key, **version_kwargs(version_id))
    return True, True


def threat_names(threats):
    """Flatten the threats list into a set of names for a DynamoDB string set."""
    names = set()
    for threat in threats or []:
        if isinstance(threat, dict):
            names.add(str(threat.get("name", threat)))
        else:
            names.add(str(threat))
    return sorted(names)


def build_audit_update(detail, promoted, now=None):
    """Return the UpdateExpression and values for one verdict.

    Every optional attribute has to join the SET clause, not trail after the
    ADD clause, or DynamoDB rejects the whole expression as a syntax error. The
    clause is therefore assembled from a list rather than concatenated, and the
    ADD is appended once at the end.
    """
    scan_result = detail.get("scanResultDetails") or {}
    s3_object = detail.get("s3ObjectDetails") or {}
    now = now or datetime.now(timezone.utc).isoformat()

    assignments = [
        "scanStatus = :scanStatus",
        "scanResultStatus = :verdict",
        "promoted = :promoted",
        "recordedAt = :now",
        "eTag = :etag",
    ]
    values = {
        ":scanStatus": {"S": str(detail.get("scanStatus"))},
        ":verdict": {"S": str(scan_result.get("scanResultStatus"))},
        ":promoted": {"BOOL": bool(promoted)},
        ":now": {"S": now},
        ":etag": {"S": str(s3_object.get("eTag"))},
        # ADD creates the attribute at 1 on the first delivery and increments
        # it on every repeat, so the item records how many times GuardDuty
        # reported this result.
        ":one": {"N": "1"},
    }

    names = threat_names(scan_result.get("threats"))
    if names:
        assignments.append("threats = :threats")
        values[":threats"] = {"SS": names}

    reasons = sorted({str(r) for r in (scan_result.get("statusReasons") or [])})
    if reasons:
        assignments.append("statusReasons = :reasons")
        values[":reasons"] = {"SS": reasons}

    return "SET " + ", ".join(assignments) + " ADD deliveries :one", values


def record(key, version_id, detail, promoted):
    """Write the verdict to the audit table and return the delivery count."""
    expression, values = build_audit_update(detail, promoted)
    response = dynamodb.update_item(
        TableName=AUDIT_TABLE,
        Key={"objectKey": {"S": key}, "versionId": {"S": audit_sort_key(version_id)}},
        UpdateExpression=expression,
        ExpressionAttributeValues=values,
        ReturnValues="UPDATED_NEW",
    )
    return int(response["Attributes"]["deliveries"]["N"])


def handler(event, context):
    detail = event["detail"]

    if detail.get("resourceType") != "S3_OBJECT":
        logger.info("Ignoring a %s scan result", detail.get("resourceType"))
        return {"action": "ignored", "resourceType": detail.get("resourceType")}

    s3_object = detail["s3ObjectDetails"]
    bucket = s3_object["bucketName"]
    key = s3_object["objectKey"]
    version_id = s3_object.get("versionId")

    scan_status = detail.get("scanStatus")
    verdict = (detail.get("scanResultDetails") or {}).get("scanResultStatus")

    clean = is_clean(scan_status, verdict)
    promoted = False
    copied_now = False

    if clean:
        promoted, copied_now = promote(bucket, key, version_id, verdict)
        logger.info(
            "%s cleared (%s), %s",
            key,
            verdict,
            "promoted" if copied_now else "already promoted",
        )
    else:
        # Left in quarantine deliberately. THREATS_FOUND is malicious, and
        # UNSUPPORTED, ACCESS_DENIED and FAILED mean the object was never
        # cleared, which is not the same thing as being clean.
        logger.warning(
            "%s held in quarantine: scanStatus=%s scanResultStatus=%s",
            key,
            scan_status,
            verdict,
        )

    # The audit records where the object ended up, not which delivery moved it.
    deliveries = record(key, version_id, detail, promoted)

    if clean:
        action = "promoted" if copied_now else "already-promoted"
    else:
        action = "held"

    return {
        "objectKey": key,
        "versionId": audit_sort_key(version_id),
        "scanStatus": scan_status,
        "scanResultStatus": verdict,
        "action": action,
        "promoted": promoted,
        "deliveries": deliveries,
    }
