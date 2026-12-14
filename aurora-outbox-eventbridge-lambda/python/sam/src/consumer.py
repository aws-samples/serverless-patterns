"""One consumer handler, shared by the inventory, notification and fulfillment functions.

The three functions differ only by the CONSUMER_NAME environment variable, which keeps
the pattern short. In a real service each of these is its own codebase.

Idempotency is a conditional insert. The primary key on (event_id, consumer) means a
replayed event inserts nothing, so the handler can tell a duplicate from new work and
skip it. event_id is the outbox row id, which is stable across redeliveries.

The claim and the work share one transaction, which is the part that is easy to get
wrong. If the claim were committed first and the work then failed, every Lambda retry
would find the claim row, report a duplicate and return successfully, so the event
would never reach the failure destination and the work would be lost. Rolling back
releases the claim and lets the retry do the work for real.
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


def _do_work(detail, event_id):
    """The real work belongs here: reserve stock, send the email, start fulfillment.

    Raising from here rolls the claim back. Lambda then retries the asynchronous
    invocation, and once those retries are used up the event goes to this consumer's
    failure destination without affecting the other two consumers.
    """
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


def handler(event, context):
    detail = event["detail"]
    event_id = detail["event_id"]

    transaction_id = db.begin_transaction()
    try:
        claimed = db.execute(
            CLAIM_EVENT,
            parameters=[
                db.param("event_id", event_id),
                db.param("consumer", CONSUMER_NAME),
            ],
            transaction_id=transaction_id,
        )

        if claimed["numberOfRecordsUpdated"] == 0:
            # Already handled by an earlier delivery. Nothing was written, so either
            # ending the transaction is fine. A delivery racing an in-flight claim
            # waits on the row lock and lands here once the other one commits.
            db.commit_transaction(transaction_id)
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

        _do_work(detail, event_id)

        # The claim becomes permanent only once the work has succeeded.
        db.commit_transaction(transaction_id)
    except Exception:
        db.rollback_transaction(transaction_id)
        raise

    return {"status": "processed"}
