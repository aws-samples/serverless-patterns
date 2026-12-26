# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

import os

import boto3
from aws_durable_execution_sdk_python import StepError, durable_execution, durable_step

db = boto3.client("dynamodb")


@durable_step
def validate(_, image):
    return all(image.get(field, {}).get("S", "").strip() for field in ("pk", "name"))


@durable_step
def enrich(_, image, event_type):
    name = image["name"]["S"]
    item = {
        "pk": image["pk"],
        "name": image["name"],
        "category": image.get("category", {"S": "UNCATEGORIZED"}),
        "event_type": {"S": event_type},
        "name_length": {"N": str(len(name))},
        "has_description": {"BOOL": "description" in image},
    }
    db.put_item(TableName=os.environ["PROCESSED_TABLE"], Item=item)


@durable_step
def notify(_, event_id, pk, event_type):
    # A second delivery of the same stream record overwrites its audit entry.
    db.put_item(
        TableName=os.environ["NOTIFICATIONS_TABLE"],
        Item={
            "notification_id": {"S": event_id},
            "record_pk": pk,
            "event_type": {"S": event_type},
        },
    )


@durable_execution
def handler(event, context):
    for record in event["Records"]:
        event_type = record["eventName"]
        if event_type == "REMOVE":
            continue

        change = record["dynamodb"]
        image = change["NewImage"]
        try:
            if not context.step(validate(image)):
                context.logger.error("Expected nonempty string attributes pk and name")
                return {"batchItemFailures": [{"itemIdentifier": change["SequenceNumber"]}]}
            context.step(enrich(image, event_type))
            context.step(notify(record["eventID"], image["pk"], event_type))
        except StepError:
            context.logger.error("Processing failed for record %s", record["eventID"])
            return {"batchItemFailures": [{"itemIdentifier": change["SequenceNumber"]}]}

    return {"batchItemFailures": []}
