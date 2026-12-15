# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Test setup. The environment must be set before the modules are imported,
because they read it and create their S3 clients at import time.
Clients read credentials when they are created, so fake ones are set here and
the tests never use real credentials."""

import os
import sys
from pathlib import Path

# The local runner resolves a function ARN to its name, so stubs register by name.
WORKER_NAME = "test-worker"

os.environ.update(
    {
        "AWS_ACCESS_KEY_ID": "testing",  # pragma: allowlist secret
        "AWS_SECRET_ACCESS_KEY": "testing",  # pragma: allowlist secret
        "AWS_SESSION_TOKEN": "testing",  # pragma: allowlist secret
        "AWS_DEFAULT_REGION": "us-east-1",
        "BUCKET_NAME": "amzn-s3-demo-test-bucket",
        "WORKER_FUNCTION_ARN": f"arn:aws:lambda:us-east-1:123456789012:function:{WORKER_NAME}:live",
        "ALLOWED_INPUT_PREFIX": "input/",
        "MAX_FILE_BYTES": "2147483648",
        "RETRY_WAIT_SECONDS": "1",
    }
)
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import boto3  # noqa: E402
import pytest  # noqa: E402
from moto import mock_aws  # noqa: E402

BUCKET = os.environ["BUCKET_NAME"]


@pytest.fixture
def s3():
    """An S3 bucket backed by moto, for the duration of one test."""
    with mock_aws():
        client = boto3.client("s3")
        client.create_bucket(Bucket=BUCKET)
        yield client


def put_inputs(client, files: dict, prefix: str = "input/"):
    """Upload {name: bytes} under prefix and return the keys."""
    for name, body in files.items():
        client.put_object(Bucket=BUCKET, Key=f"{prefix}{name}", Body=body)
    return [f"{prefix}{name}" for name in files]
