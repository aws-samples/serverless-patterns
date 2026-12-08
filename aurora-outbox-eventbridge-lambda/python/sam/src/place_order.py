"""Writes an order and its outbox row in one transaction.

This is the whole point of the outbox: the order row and the event that announces it
are committed together. There is no window where one exists without the other, and
no call to EventBridge inside the transaction that could fail halfway.

In a real service this runs behind an API, for example a FastAPI route or
Amazon API Gateway. Here it is a Lambda function you invoke directly.
"""

import json

import db

INSERT_ORDER = """
INSERT INTO orders (customer_id, amount)
VALUES (:customer_id, CAST(:amount AS numeric))
RETURNING id
"""

INSERT_OUTBOX = """
INSERT INTO outbox (aggregate_id, event_type, payload)
VALUES (CAST(:aggregate_id AS uuid), :event_type, CAST(:payload AS jsonb))
RETURNING id
"""

EVENT_TYPE = "OrderPlaced"


def handler(event, context):
    customer_id = event.get("customer_id", "customer-001")
    amount = event.get("amount", 49.99)
    items = event.get("items", [])

    transaction_id = db.begin_transaction()
    try:
        created = db.execute(
            INSERT_ORDER,
            parameters=[
                db.param("customer_id", customer_id),
                # Passed as text and cast, so the decimal value is never a float.
                db.param("amount", str(amount)),
            ],
            transaction_id=transaction_id,
            as_json=True,
        )
        order_id = json.loads(created["formattedRecords"])[0]["id"]

        payload = {
            "order_id": order_id,
            "customer_id": customer_id,
            "amount": str(amount),
            "items": items,
        }
        queued = db.execute(
            INSERT_OUTBOX,
            parameters=[
                db.param("aggregate_id", order_id),
                db.param("event_type", EVENT_TYPE),
                db.param("payload", json.dumps(payload)),
            ],
            transaction_id=transaction_id,
            as_json=True,
        )
        outbox_id = json.loads(queued["formattedRecords"])[0]["id"]

        # Both rows become visible at the same moment, or neither does.
        db.commit_transaction(transaction_id)
    except Exception:
        db.rollback_transaction(transaction_id)
        raise

    print(
        json.dumps(
            {"status": "committed", "order_id": order_id, "outbox_id": outbox_id}
        )
    )
    return {"order_id": order_id, "outbox_id": outbox_id, "event_type": EVENT_TYPE}
