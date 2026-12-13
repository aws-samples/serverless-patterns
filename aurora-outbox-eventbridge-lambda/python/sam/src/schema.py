"""Creates the tables the pattern needs.

The stack runs this through a CloudFormation custom resource on create, so a deploy
needs no follow-up step. You can also invoke the function directly to re-apply the
schema; every statement uses IF NOT EXISTS, so running it again is harmless.

cfnresponse is only available to functions whose code is inline in the template, so
the response is sent here instead. Every path answers CloudFormation, including
failures, so a broken deploy fails fast rather than waiting out the timeout.
"""

import json
import traceback
import urllib.request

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
    # attempts and last_error track rows EventBridge rejected, so one bad row does
    # not hold up the rows behind it.
    """
    CREATE TABLE IF NOT EXISTS outbox (
        id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        aggregate_id uuid        NOT NULL,
        event_type   text        NOT NULL,
        payload      jsonb       NOT NULL,
        created_at   timestamptz NOT NULL DEFAULT now(),
        sent_at      timestamptz,
        attempts     integer     NOT NULL DEFAULT 0,
        last_error   text
    )
    """,
    # Keeps an outbox table created by an earlier version of this pattern working.
    "ALTER TABLE outbox ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0",
    "ALTER TABLE outbox ADD COLUMN IF NOT EXISTS last_error text",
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


def _apply():
    for statement in STATEMENTS:
        db.execute(statement)
    print(json.dumps({"statements": len(STATEMENTS)}))
    return {"statements": len(STATEMENTS)}


def _respond(event, context, status, data):
    body = json.dumps(
        {
            "Status": status,
            "Reason": f"See CloudWatch log stream {context.log_stream_name}",
            "PhysicalResourceId": event.get("PhysicalResourceId")
            or context.log_stream_name,
            "StackId": event["StackId"],
            "RequestId": event["RequestId"],
            "LogicalResourceId": event["LogicalResourceId"],
            "Data": data,
        }
    ).encode()
    request = urllib.request.Request(
        event["ResponseURL"],
        data=body,
        method="PUT",
        headers={"content-type": "", "content-length": str(len(body))},
    )
    with urllib.request.urlopen(request) as response:
        print(json.dumps({"cloudformation_response": response.status, "status": status}))


def handler(event, context):
    request_type = event.get("RequestType")

    # A direct invoke, e.g. to re-apply the schema by hand.
    if request_type is None:
        return _apply()

    try:
        # Update needs no work: the statements are idempotent and the tables hold data.
        # Delete needs none either, because the cluster goes with the stack.
        data = _apply() if request_type == "Create" else {"skipped": request_type}
        _respond(event, context, "SUCCESS", data)
    except Exception as error:
        traceback.print_exc()
        # Report the failure instead of re-raising, so CloudFormation gets one answer
        # and the stack rolls back now rather than after the custom resource timeout.
        _respond(event, context, "FAILED", {"error": str(error)[:900]})

    return {"requestType": request_type}
