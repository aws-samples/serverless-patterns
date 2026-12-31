#!/usr/bin/env python3
"""Empty this stack's buckets so that `sam delete` can remove them.

CloudFormation will not delete a bucket that still holds objects, and the
quarantine bucket is versioned, so every version and delete marker has to go,
not just the current objects. Without this, `sam delete` leaves the stack in
DELETE_FAILED:

    QuarantineBucket  The bucket you tried to delete is not empty.
                      You must delete all versions in the bucket. (409)

This deletes data, so it does nothing until you pass --confirm. Anything still
sitting in the quarantine bucket failed a scan or was never cleared, so look
before you empty it.

    python3 tools/empty_buckets.py --stack-name STACK            # report only
    python3 tools/empty_buckets.py --stack-name STACK --confirm   # empty them
"""

import argparse
import sys

import boto3
from botocore.exceptions import ClientError


def stack_outputs(stack_name):
    cfn = boto3.client("cloudformation")
    stack = cfn.describe_stacks(StackName=stack_name)["Stacks"][0]
    return {o["OutputKey"]: o["OutputValue"] for o in stack.get("Outputs", [])}


def every_version(s3, bucket):
    """Yield every object version and delete marker in the bucket."""
    for page in s3.get_paginator("list_object_versions").paginate(Bucket=bucket):
        for entry in page.get("Versions", []) + page.get("DeleteMarkers", []):
            yield {"Key": entry["Key"], "VersionId": entry["VersionId"]}


def empty(s3, bucket, confirm):
    entries = list(every_version(s3, bucket))
    if confirm:
        # delete_objects takes up to 1,000 keys per call.
        for start in range(0, len(entries), 1000):
            s3.delete_objects(
                Bucket=bucket, Delete={"Objects": entries[start : start + 1000]}
            )
    return len(entries)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stack-name", required=True, help="The deployed stack")
    parser.add_argument(
        "--confirm",
        action="store_true",
        help="Actually delete. Without it, the script only reports.",
    )
    args = parser.parse_args()

    try:
        outputs = stack_outputs(args.stack_name)
    except ClientError as error:
        print(f"Could not read stack {args.stack_name}: {error}", file=sys.stderr)
        return 1

    buckets = [
        outputs.get("QuarantineBucketName"),
        outputs.get("CleanBucketName"),
    ]
    if not all(buckets):
        print("Stack outputs are missing the bucket names.", file=sys.stderr)
        return 1

    s3 = boto3.client("s3")
    verb = "Deleted" if args.confirm else "Would delete"
    for bucket in buckets:
        count = empty(s3, bucket, args.confirm)
        print(f"{verb} {count} version(s) and delete marker(s) from {bucket}")

    if args.confirm:
        print("\nBoth buckets are empty. Run sam delete next.")
    else:
        print("\nNothing was changed. Re-run with --confirm, then run sam delete.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
