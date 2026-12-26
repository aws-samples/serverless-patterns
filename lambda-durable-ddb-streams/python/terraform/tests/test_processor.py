# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

import json
import os
import unittest
from unittest.mock import patch

from aws_durable_execution_sdk_python.execution import InvocationStatus
from aws_durable_execution_sdk_python_testing.runner import DurableFunctionTestRunner

import processor


def change(sequence, action, name):
    stream = {"SequenceNumber": sequence}
    if action != "REMOVE":
        stream["NewImage"] = {"pk": {"S": "book"}, "name": {"S": name}}
    return {"eventID": f"event-{sequence}", "eventName": action, "dynamodb": stream}


@patch.dict(os.environ, PROCESSED_TABLE="processed", NOTIFICATIONS_TABLE="notifications")
class StreamTests(unittest.TestCase):
    def process(self, *records):
        with DurableFunctionTestRunner(handler=processor.handler) as runner:
            result = runner.run(input=json.dumps({"Records": records}), execution_timeout=15)
        self.assertEqual(result.status, InvocationStatus.SUCCEEDED)
        return json.loads(result.result)["batchItemFailures"]

    @patch.object(processor, "db")
    def test_redelivery_and_updates(self, db):
        inserted = change("41", "INSERT", "Book")
        updated = change("42", "MODIFY", "Notebook")
        updated["dynamodb"]["NewImage"]["description"] = {"S": "Pocket size"}
        self.assertEqual(self.process(inserted), [])
        self.assertEqual(self.process(inserted, updated, change("43", "REMOVE", None)), [])

        writes = [call.kwargs for call in db.put_item.call_args_list]
        self.assertEqual([w["TableName"] for w in writes], ["processed", "notifications"] * 3)
        self.assertEqual(writes[:2], writes[2:4])
        self.assertEqual(writes[4]["Item"]["name_length"], {"N": "8"})
        self.assertEqual(writes[4]["Item"]["has_description"], {"BOOL": True})
        self.assertEqual(writes[5]["Item"]["notification_id"], {"S": "event-42"})
        self.assertEqual(writes[5]["Item"]["event_type"], {"S": "MODIFY"})

    @patch.object(processor, "db")
    def test_stop_at_first_bad_record(self, db):
        with self.assertLogs(level="ERROR"):
            failures = self.process(
                change("51", "INSERT", "Book"),
                change("52", "MODIFY", " "),
                change("53", "MODIFY", "Notebook"),
            )
        self.assertEqual(failures, [{"itemIdentifier": "52"}])
        self.assertEqual(db.put_item.call_count, 2)

    @patch.object(processor, "db")
    def test_failed_notification(self, db):
        def fail_notification(*, TableName, Item):
            if TableName == "notifications":
                raise RuntimeError("write failed")

        db.put_item.side_effect = fail_notification
        with self.assertLogs(level="ERROR"):
            failures = self.process(change("61", "INSERT", "Book"))
        self.assertEqual(failures, [{"itemIdentifier": "61"}])
        self.assertEqual(db.put_item.call_args.kwargs["TableName"], "notifications")
