"""Publishes unsent outbox rows to EventBridge, then marks them sent.

FOR UPDATE SKIP LOCKED is what makes this safe to run concurrently: each run locks
the rows it claims and skips rows another run already holds, so no row is published
twice by two overlapping relays.

Delivery is at-least-once by design. PutEvents happens before the commit, so if the
commit fails after a successful publish, the rows stay unsent and go out again on the
next run. That is why every consumer is idempotent.
"""

import json
import os

import boto3

import db

events = boto3.client("events")

BUS_NAME = os.environ["BUS_NAME"]
EVENT_SOURCE = os.environ["EVENT_SOURCE"]
BATCH_SIZE = int(os.environ.get("BATCH_SIZE", "50"))

# PutEvents accepts at most 10 entries per call.
PUT_EVENTS_LIMIT = 10

CLAIM_UNSENT = """
SELECT id, aggregate_id, event_type, payload, created_at
FROM outbox
WHERE sent_at IS NULL
ORDER BY created_at
LIMIT :batch_size
FOR UPDATE SKIP LOCKED
"""

MARK_SENT = """
UPDATE outbox
SET sent_at = now()
WHERE id = ANY(CAST(:ids AS uuid[]))
"""


def _to_entry(row):
    payload = row["payload"]
    # A jsonb column can arrive as a nested object or as a JSON string.
    if isinstance(payload, str):
        payload = json.loads(payload)
    return {
        "EventBusName": BUS_NAME,
        "Source": EVENT_SOURCE,
        "DetailType": row["event_type"],
        "Detail": json.dumps(
            {
                # The outbox row id is the consumers' idempotency key.
                "event_id": row["id"],
                "aggregate_id": row["aggregate_id"],
                "occurred_at": row["created_at"],
                "data": payload,
            }
        ),
    }


def _publish(entries):
    for start in range(0, len(entries), PUT_EVENTS_LIMIT):
        chunk = entries[start : start + PUT_EVENTS_LIMIT]
        response = events.put_events(Entries=chunk)
        if response.get("FailedEntryCount"):
            rejected = [e for e in response["Entries"] if e.get("ErrorCode")]
            # Raising rolls the transaction back, so the rows stay unsent and retry.
            raise RuntimeError(
                f"PutEvents rejected {response['FailedEntryCount']} entries: {rejected}"
            )


def handler(event, context):
    transaction_id = db.begin_transaction()
    try:
        claimed = db.execute(
            CLAIM_UNSENT,
            parameters=[db.param("batch_size", BATCH_SIZE)],
            transaction_id=transaction_id,
            as_json=True,
        )
        rows = json.loads(claimed["formattedRecords"])

        if not rows:
            db.commit_transaction(transaction_id)
            return {"published": 0}

        _publish([_to_entry(row) for row in rows])

        # Postgres array literal, e.g. {uuid-1,uuid-2}
        ids = "{" + ",".join(row["id"] for row in rows) + "}"
        db.execute(
            MARK_SENT,
            parameters=[db.param("ids", ids)],
            transaction_id=transaction_id,
        )
        db.commit_transaction(transaction_id)
    except Exception:
        db.rollback_transaction(transaction_id)
        raise

    print(json.dumps({"published": len(rows), "bus": BUS_NAME}))
    return {"published": len(rows)}
