"""Publishes unsent outbox rows to EventBridge, then marks them sent.

FOR UPDATE SKIP LOCKED is what makes this safe to run concurrently: each run locks
the rows it claims and skips rows another run already holds, so no row is published
twice by two overlapping relays.

Delivery is at-least-once by design. PutEvents happens before the commit, so if the
commit fails after a successful publish, the rows stay unsent and go out again on the
next run. That is why every consumer is idempotent.

PutEvents can reject individual entries while accepting the rest. Rejections are recorded
per row rather than failing the batch, because one permanently bad row would otherwise roll
back every run, hold up newer rows behind it and republish the good rows in its batch every
minute. A row that reaches MAX_ATTEMPTS is left for an operator to look at. See the README.
"""

import json
import os

import boto3

import db

events = boto3.client("events")

BUS_NAME = os.environ["BUS_NAME"]
EVENT_SOURCE = os.environ["EVENT_SOURCE"]
BATCH_SIZE = int(os.environ.get("BATCH_SIZE", "50"))
MAX_ATTEMPTS = int(os.environ.get("MAX_ATTEMPTS", "5"))

# PutEvents accepts at most 10 entries per call, and the whole request must stay under
# 1 MB. That limit is on the request, not the entry, so a batch is packed by size as well
# as by count. Default leaves headroom for the request envelope.
PUT_EVENTS_LIMIT = 10
MAX_REQUEST_BYTES = int(os.environ.get("MAX_REQUEST_BYTES", "1000000"))

CLAIM_UNSENT = """
SELECT id, aggregate_id, event_type, payload, created_at
FROM outbox
WHERE sent_at IS NULL
  AND attempts < :max_attempts
ORDER BY created_at
LIMIT :batch_size
FOR UPDATE SKIP LOCKED
"""

MARK_SENT = """
UPDATE outbox
SET sent_at = now()
WHERE id = ANY(CAST(:ids AS uuid[]))
"""

MARK_REJECTED = """
UPDATE outbox
SET attempts = attempts + 1,
    last_error = :last_error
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


def _entry_size(entry):
    """The size EventBridge counts for an entry: Source, DetailType and Detail."""
    return sum(
        len(entry[field].encode("utf-8"))
        for field in ("Source", "DetailType", "Detail")
    )


def _publish(rows):
    """Returns the rows EventBridge accepted, and the rejected ones with their error.

    PutEvents returns its results in request order, so each result lines up with the
    row at the same position. A call that fails outright raises, which rolls the
    transaction back and leaves every row in it unsent for the next run.
    """
    sent, rejected = [], []
    batch = []
    batch_bytes = 0

    def flush():
        nonlocal batch, batch_bytes
        if not batch:
            return
        response = events.put_events(Entries=[entry for _, entry in batch])
        for (row, _), result in zip(batch, response["Entries"]):
            if result.get("ErrorCode"):
                error = f"{result['ErrorCode']}: {result.get('ErrorMessage', '')}".strip()
                rejected.append((row, error))
            else:
                sent.append(row)
        batch, batch_bytes = [], 0

    for row in rows:
        entry = _to_entry(row)
        size = _entry_size(entry)
        if size >= MAX_REQUEST_BYTES:
            # One entry already fills a request, so this row can never be sent.
            rejected.append(
                (row, f"EntryTooLarge: {size} bytes, limit {MAX_REQUEST_BYTES}")
            )
            continue
        if batch and (
            len(batch) >= PUT_EVENTS_LIMIT or batch_bytes + size >= MAX_REQUEST_BYTES
        ):
            flush()
        batch.append((row, entry))
        batch_bytes += size

    flush()
    return sent, rejected


def _id_array(rows):
    # Postgres array literal, e.g. {uuid-1,uuid-2}
    return "{" + ",".join(row["id"] for row in rows) + "}"


def handler(event, context):
    transaction_id = db.begin_transaction()
    try:
        claimed = db.execute(
            CLAIM_UNSENT,
            parameters=[
                db.param("batch_size", BATCH_SIZE),
                db.param("max_attempts", MAX_ATTEMPTS),
            ],
            transaction_id=transaction_id,
            as_json=True,
        )
        rows = json.loads(claimed["formattedRecords"])

        if not rows:
            db.commit_transaction(transaction_id)
            return {"published": 0, "rejected": 0}

        sent, rejected = _publish(rows)

        if sent:
            db.execute(
                MARK_SENT,
                parameters=[db.param("ids", _id_array(sent))],
                transaction_id=transaction_id,
            )

        # Group by error so a batch of rejections costs a couple of statements.
        by_error = {}
        for row, error in rejected:
            by_error.setdefault(error, []).append(row)
        for error, error_rows in by_error.items():
            db.execute(
                MARK_REJECTED,
                parameters=[
                    db.param("ids", _id_array(error_rows)),
                    db.param("last_error", error[:500]),
                ],
                transaction_id=transaction_id,
            )

        db.commit_transaction(transaction_id)
    except Exception:
        db.rollback_transaction(transaction_id)
        raise

    if rejected:
        print(
            json.dumps(
                {
                    "published": len(sent),
                    "rejected": len(rejected),
                    "errors": sorted(by_error),
                    "note": f"a row is left alone after {MAX_ATTEMPTS} attempts",
                }
            )
        )
    else:
        print(json.dumps({"published": len(sent), "bus": BUS_NAME}))

    return {"published": len(sent), "rejected": len(rejected)}
