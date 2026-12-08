"""Creates the tables the pattern needs. Invoke once after deploying.

Every statement uses IF NOT EXISTS, so running it again is harmless.
"""

import db

STATEMENTS = [
    # The business table. In a real service this is whatever the order lives in.
    """
    CREATE TABLE IF NOT EXISTS orders (
        id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        customer_id text        NOT NULL,
        amount      numeric(12, 2) NOT NULL,
        status      text        NOT NULL DEFAULT 'PLACED',
        created_at  timestamptz NOT NULL DEFAULT now()
    )
    """,
    # The outbox. Written in the same transaction as the order, read by the relay.
    """
    CREATE TABLE IF NOT EXISTS outbox (
        id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        aggregate_id uuid        NOT NULL,
        event_type   text        NOT NULL,
        payload      jsonb       NOT NULL,
        created_at   timestamptz NOT NULL DEFAULT now(),
        sent_at      timestamptz
    )
    """,
    # Lets the relay find unsent rows in insertion order without scanning sent ones.
    """
    CREATE INDEX IF NOT EXISTS outbox_unsent_idx
        ON outbox (created_at)
        WHERE sent_at IS NULL
    """,
    # Consumer idempotency. The primary key is the outbox row id plus the consumer,
    # so a replayed event is a duplicate key rather than repeated work.
    """
    CREATE TABLE IF NOT EXISTS processed_events (
        event_id     uuid        NOT NULL,
        consumer     text        NOT NULL,
        processed_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (event_id, consumer)
    )
    """,
]


def handler(event, context):
    for statement in STATEMENTS:
        db.execute(statement)
    print(f"Applied {len(STATEMENTS)} statements")
    return {"statements": len(STATEMENTS)}
