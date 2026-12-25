#!/usr/bin/env python3
"""Empty this stack's buckets so that `sam delete` can remove them.

Two things block deletion, and only one of them is obvious:

  1. The source bucket still holds the documents you uploaded. CloudFormation
     will not delete a bucket with objects in it.
  2. The vector bucket still holds an index. Each run creates its index with
     the S3 Vectors API rather than CloudFormation, so the index is not a stack
     resource and nothing deletes it when the stack goes away.

Without this, `sam delete` leaves the stack in DELETE_FAILED:

    SourceBucket  The bucket you tried to delete is not empty (409)
    VectorBucket  The specified vector bucket is not empty (409)

This deletes data, so it does nothing until you pass --confirm.

    python3 tools/cleanup.py --stack-name STACK            # report only
    python3 tools/cleanup.py --stack-name STACK --confirm   # empty them

Needs boto3 1.39.0 or later for the s3vectors client; see requirements.txt.
"""

import argparse
import sys

import boto3
from botocore.exceptions import ClientError


def stack_outputs(stack_name):
    cfn = boto3.client("cloudformation")
    stacks = cfn.describe_stacks(StackName=stack_name)["Stacks"]
    return {o["OutputKey"]: o["OutputValue"] for o in stacks[0].get("Outputs", [])}


def list_indexes(s3vectors, vector_bucket):
    names, token = [], None
    while True:
        kwargs = {"vectorBucketName": vector_bucket}
        if token:
            kwargs["nextToken"] = token
        response = s3vectors.list_indexes(**kwargs)
        names.extend(i["indexName"] for i in response.get("indexes", []))
        token = response.get("nextToken")
        if not token:
            return names


def list_objects(s3, bucket):
    keys = []
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=bucket):
        keys.extend(o["Key"] for o in page.get("Contents", []))
    return keys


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

    vector_bucket = outputs.get("VectorBucket")
    source_bucket = outputs.get("SourceBucketName")
    if not vector_bucket or not source_bucket:
        print(
            "Stack outputs are missing VectorBucket or SourceBucketName.",
            file=sys.stderr,
        )
        return 1

    s3 = boto3.client("s3")
    s3vectors = boto3.client("s3vectors")

    indexes = list_indexes(s3vectors, vector_bucket)
    keys = list_objects(s3, source_bucket)

    verb = "Deleting" if args.confirm else "Would delete"
    print(f"{verb} {len(indexes)} index(es) from vector bucket {vector_bucket}")
    for name in indexes:
        print(f"  {name}")
        if args.confirm:
            s3vectors.delete_index(vectorBucketName=vector_bucket, indexName=name)

    print(f"{verb} {len(keys)} object(s) from source bucket {source_bucket}")
    if args.confirm:
        # delete_objects takes up to 1,000 keys per call.
        for start in range(0, len(keys), 1000):
            batch = [{"Key": k} for k in keys[start : start + 1000]]
            s3.delete_objects(Bucket=source_bucket, Delete={"Objects": batch})

    if not args.confirm and (indexes or keys):
        print("\nNothing was changed. Re-run with --confirm, then run sam delete.")
    elif args.confirm:
        print("\nBoth buckets are empty. Run sam delete next.")

    return 0


if __name__ == "__main__":
    sys.exit(main())
