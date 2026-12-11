#!/usr/bin/env python3
"""Release Object Lock protection on a bucket so the stack can be deleted.

Object Lock is doing its job when `sam delete` fails: CloudFormation cannot
remove a bucket that still holds objects, and the objects cannot be deleted
while they are locked. Emptying the bucket therefore takes three steps, in this
order:

  1. turn OFF every legal hold, which no permission can bypass;
  2. delete every object version with BypassGovernanceRetention, which needs
     s3:BypassGovernanceRetention;
  3. delete the delete markers left behind.

This permanently deletes data, so it does nothing until you pass --confirm.

    python3 tools/release_locks.py --bucket BUCKET            # report only
    python3 tools/release_locks.py --bucket BUCKET --confirm  # empty it

COMPLIANCE-mode versions cannot be deleted by anyone, including the account root
user, until their retain-until date passes. The script reports those separately
and leaves them alone; waiting is the only option.
"""

import argparse
import sys
from datetime import datetime, timezone

import boto3
from botocore.exceptions import ClientError


def iter_versions(s3, bucket):
    """Yield every object version and delete marker in the bucket."""
    paginator = s3.get_paginator("list_object_versions")
    for page in paginator.paginate(Bucket=bucket):
        for version in page.get("Versions", []):
            yield "version", version
        for marker in page.get("DeleteMarkers", []):
            yield "marker", marker


def lock_state(s3, bucket, key, version_id):
    """Return (legal_hold_on, retain_until, mode) for one object version."""
    legal_hold_on = False
    retain_until = None
    mode = None

    try:
        response = s3.get_object_legal_hold(Bucket=bucket, Key=key, VersionId=version_id)
        legal_hold_on = response["LegalHold"]["Status"] == "ON"
    except ClientError as error:
        if error.response["Error"]["Code"] not in (
            "NoSuchObjectLockConfiguration",
            "ObjectLockConfigurationNotFoundError",
        ):
            raise

    try:
        response = s3.get_object_retention(Bucket=bucket, Key=key, VersionId=version_id)
        retain_until = response["Retention"].get("RetainUntilDate")
        mode = response["Retention"].get("Mode")
    except ClientError as error:
        if error.response["Error"]["Code"] not in (
            "NoSuchObjectLockConfiguration",
            "ObjectLockConfigurationNotFoundError",
        ):
            raise

    return legal_hold_on, retain_until, mode


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bucket", required=True, help="Bucket to empty")
    parser.add_argument(
        "--confirm",
        action="store_true",
        help="Actually delete. Without it, the script only reports.",
    )
    args = parser.parse_args()

    s3 = boto3.client("s3")
    now = datetime.now(timezone.utc)

    holds_released = deleted = markers_removed = 0
    blocked = []

    for kind, entry in iter_versions(s3, args.bucket):
        key, version_id = entry["Key"], entry["VersionId"]

        # Delete markers carry no lock of their own.
        if kind == "marker":
            if args.confirm:
                s3.delete_object(Bucket=args.bucket, Key=key, VersionId=version_id)
            markers_removed += 1
            continue

        legal_hold_on, retain_until, mode = lock_state(s3, args.bucket, key, version_id)

        if mode == "COMPLIANCE" and retain_until and retain_until > now:
            blocked.append((key, version_id, retain_until))
            continue

        if legal_hold_on:
            if args.confirm:
                s3.put_object_legal_hold(
                    Bucket=args.bucket,
                    Key=key,
                    VersionId=version_id,
                    LegalHold={"Status": "OFF"},
                )
            holds_released += 1

        if args.confirm:
            # Governance-mode retention still in force needs the bypass. Passing
            # it when nothing is locked is harmless.
            s3.delete_object(
                Bucket=args.bucket,
                Key=key,
                VersionId=version_id,
                BypassGovernanceRetention=True,
            )
        deleted += 1

    if args.confirm:
        print(f"Released {holds_released} legal hold(s)")
        print(f"Deleted {deleted} object version(s) and {markers_removed} delete marker(s)")
    else:
        print(f"Would release {holds_released} legal hold(s)")
        print(
            f"Would delete {deleted} object version(s) "
            f"and {markers_removed} delete marker(s)"
        )

    if blocked:
        print(
            f"\n{len(blocked)} COMPLIANCE-mode version(s) cannot be deleted by anyone "
            "until the retain-until date passes:"
        )
        for key, version_id, retain_until in blocked[:10]:
            print(f"  {key} ({version_id}) until {retain_until.isoformat()}")
        if len(blocked) > 10:
            print(f"  ... and {len(blocked) - 10} more")
        print("\nThe bucket, and so the stack, cannot be deleted before then.")
        return 1

    if not args.confirm and (deleted or markers_removed or holds_released):
        print("\nNothing was changed. Re-run with --confirm to empty the bucket.")

    return 0


if __name__ == "__main__":
    sys.exit(main())
