"""One consumer handler, shared by the inventory, notification and fulfillment functions.

The three functions differ only by the CONSUMER_NAME environment variable, which keeps
the pattern short. In a real service each of these is its own codebase.

Idempotency is a conditional insert. The primary key on (event_id, consumer) means a
replayed event inserts nothing, so the handler can tell a duplicate from new work and
skip it. event_id is the outbox row id, which is stable across redeliveries.
"""

import json
import os

import db

CONSUMER_NAME = os.environ["CONSUMER_NAME"]

CLAIM_EVENT = """
INSERT INTO processed_events (event_id, consumer)
VALUES (CAST(:event_id AS uuid), :consumer)
ON CONFLICT (event_id, consumer) DO NOTHING
"""


def handler(event, context):
    detail = event["detail"]
    event_id = detail["event_id"]

    claimed = db.execute(
        CLAIM_EVENT,
        parameters=[
            db.param("event_id", event_id),
            db.param("consumer", CONSUMER_NAME),
        ],
    )

    if claimed["numberOfRecordsUpdated"] == 0:
        print(
            json.dumps(
                {
                    "consumer": CONSUMER_NAME,
                    "event_id": event_id,
                    "status": "duplicate_skipped",
                }
            )
        )
        return {"status": "duplicate_skipped"}

    # The real work belongs here: reserve stock, send the email, start fulfillment.
    # Raising instead would retry per the rule's retry policy, then go to this
    # consumer's dead-letter queue without affecting the other two consumers.
    print(
        json.dumps(
            {
                "consumer": CONSUMER_NAME,
                "event_id": event_id,
                "order_id": detail.get("aggregate_id"),
                "status": "processed",
            }
        )
    )
    return {"status": "processed"}
