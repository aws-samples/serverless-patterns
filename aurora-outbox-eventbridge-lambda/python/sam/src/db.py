"""Shared RDS Data API helpers.

The Data API is an IAM-authenticated AWS API endpoint, so these functions need no
VPC configuration, no database driver and no connection pool.
"""

import os
import time

import boto3
from botocore.exceptions import ClientError

rds = boto3.client("rds-data")

CLUSTER_ARN = os.environ["CLUSTER_ARN"]
SECRET_ARN = os.environ["SECRET_ARN"]
DB_NAME = os.environ["DB_NAME"]

# A cluster with MinCapacity 0 pauses when idle. The first call after a pause fails with
# DatabaseResumingException while Aurora resumes it, so retry rather than fail the invoke.
RESUME_ERRORS = ("DatabaseResumingException", "DatabaseNotFoundException")
MAX_ATTEMPTS = int(os.environ.get("DB_MAX_ATTEMPTS", "8"))
RETRY_SECONDS = int(os.environ.get("DB_RETRY_SECONDS", "5"))


def _with_resume_retry(call, **kwargs):
    for attempt in range(1, MAX_ATTEMPTS + 1):
        try:
            return call(**kwargs)
        except ClientError as error:
            code = error.response["Error"]["Code"]
            if code not in RESUME_ERRORS or attempt == MAX_ATTEMPTS:
                raise
            print(f"Cluster resuming ({code}), attempt {attempt} of {MAX_ATTEMPTS}")
            time.sleep(RETRY_SECONDS)
    raise RuntimeError("unreachable")


def _base(transaction_id=None):
    args = {"resourceArn": CLUSTER_ARN, "secretArn": SECRET_ARN, "database": DB_NAME}
    if transaction_id:
        args["transactionId"] = transaction_id
    return args


def execute(sql, parameters=None, transaction_id=None, as_json=False):
    """Run one statement. With as_json the rows come back as a JSON string."""
    args = _base(transaction_id)
    args["sql"] = sql
    if parameters:
        args["parameters"] = parameters
    if as_json:
        # formatRecordsAs saves us from decoding the Data API's per-column value shapes.
        args["formatRecordsAs"] = "JSON"
    return _with_resume_retry(rds.execute_statement, **args)


def begin_transaction():
    return _with_resume_retry(rds.begin_transaction, **_base())["transactionId"]


def commit_transaction(transaction_id):
    return rds.commit_transaction(
        resourceArn=CLUSTER_ARN, secretArn=SECRET_ARN, transactionId=transaction_id
    )


def rollback_transaction(transaction_id):
    try:
        rds.rollback_transaction(
            resourceArn=CLUSTER_ARN, secretArn=SECRET_ARN, transactionId=transaction_id
        )
    except ClientError as error:
        # The transaction may already be gone, which is not worth masking the real error.
        print(f"Rollback failed: {error}")


def param(name, value):
    """Build a Data API parameter, picking the field from the Python type."""
    if isinstance(value, bool):
        return {"name": name, "value": {"booleanValue": value}}
    if isinstance(value, int):
        return {"name": name, "value": {"longValue": value}}
    if isinstance(value, float):
        return {"name": name, "value": {"doubleValue": value}}
    if value is None:
        return {"name": name, "value": {"isNull": True}}
    return {"name": name, "value": {"stringValue": str(value)}}
