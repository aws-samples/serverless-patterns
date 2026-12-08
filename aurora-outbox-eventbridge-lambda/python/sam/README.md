# Transactional outbox: Amazon Aurora PostgreSQL to Amazon EventBridge and AWS Lambda

This pattern removes the dual write between a relational database and an event bus. A writer function stores an order row and an outbox row in one Aurora PostgreSQL transaction. A relay function runs on a schedule, claims unsent outbox rows with `FOR UPDATE SKIP LOCKED`, publishes them to a custom Amazon EventBridge bus, and marks them sent. Three Lambda consumers react through their own EventBridge rules, each with a retry policy and its own Amazon SQS dead-letter queue.

If you already have an outbox table and a thread polling it inside your API process, this pattern keeps the table and moves the poller and the subscribers to managed services:

| You have today | After this pattern |
| --- | --- |
| Outbox table and a thread polling it | Same table, a relay function on an EventBridge Scheduler schedule |
| Subscribers inside the API process | Three Lambda consumers behind their own EventBridge rules |
| Retries in a loop | EventBridge and Lambda retry policies, one SQS dead-letter queue per consumer |
| Duplicate handling written by hand | Idempotency key is the outbox row id, in a `processed_events` table |

The functions reach the database through the [RDS Data API](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/data-api.html), an IAM-authenticated endpoint, so there is no VPC configuration, no database driver and no connection pool.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/aurora-outbox-eventbridge-lambda

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [AWS Serverless Application Model](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-install.html) (AWS SAM) installed
* A default VPC in the Region you deploy to. Aurora places the cluster in the default DB subnet group.
* The template pins Aurora PostgreSQL 17.7 because the RDS Data API requires version 16.1 or later, 17.4 or later, or 18.3 or later. Check [supported Regions and engine versions](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Concepts.Aurora_Fea_Regions_DB-eng.Feature.Data_API.html) before changing it.

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ```
    git clone https://github.com/aws-samples/serverless-patterns
    ```
1. Change directory to the pattern directory:
    ```
    cd serverless-patterns/aurora-outbox-eventbridge-lambda/python/sam
    ```
1. From the command line, use AWS SAM to deploy the AWS resources for the pattern as specified in the template.yaml file:
    ```
    sam deploy --guided
    ```
1. During the prompts:
    * Enter a stack name
    * Enter the desired AWS Region
    * Allow SAM CLI to create IAM roles with the required permissions.

    Once you have run `sam deploy --guided` mode once and saved arguments to a configuration file (samconfig.toml), you can use `sam deploy` in future to use these defaults.

1. Note the outputs from the SAM deployment process. These contain the resource names and/or ARNs which are used for testing.

1. Create the tables by invoking the schema function once. Use the `SchemaFunctionName` output:
    ```bash
    aws lambda invoke --function-name ENTER_SCHEMA_FUNCTION_NAME response.json && cat response.json
    ```

## How it works

The cluster holds three tables, created by the schema function:

* `orders` stands in for your business table.
* `outbox` holds one row per event, with a `sent_at` column that is null until the relay publishes it.
* `processed_events` records which consumer has handled which outbox row id.

`PlaceOrderFunction` opens a transaction, inserts the order, inserts the outbox row, and commits. Both rows become visible at the same moment, so an order can never exist without its event, and no call to EventBridge happens inside the transaction where it could fail halfway.

`RelayFunction` runs on an EventBridge Scheduler schedule, every minute by default. It selects unsent rows with `FOR UPDATE SKIP LOCKED`, which locks the rows it claims and skips rows another run already holds, so two overlapping relays never publish the same row. It calls `PutEvents` in batches of 10, then sets `sent_at` and commits.

Publishing happens before the commit. If the commit fails after a successful publish, the rows stay unsent and go out again on the next run. Delivery is therefore at-least-once, which is why each consumer is idempotent: it inserts the outbox row id into `processed_events` with `ON CONFLICT DO NOTHING` and skips the event when the insert affects no rows.

`InventoryFunction`, `NotificationFunction` and `FulfillmentFunction` each have their own EventBridge rule matching `source` and `detail-type`. One failing consumer does not affect the other two. All three share one handler and differ only by the `CONSUMER_NAME` environment variable, to keep the pattern short. In a real service each is its own codebase, and each owns its own datastore rather than sharing this cluster.

### Where a failed event ends up

EventBridge invokes Lambda asynchronously, so there are two different failures to catch and each consumer configures both. They point at the same queue, so one dead-letter queue per consumer holds either kind:

| Failure | Caught by | Retries |
| --- | --- | --- |
| EventBridge cannot deliver the event, for example the function is gone, permissions are missing, or Lambda throttles | The rule's `DeadLetterConfig` | `RetryPolicy` on the rule, 4 attempts |
| The handler runs and raises | The function's `EventInvokeConfig` failure destination | Lambda's async retries, 2 attempts |

This distinction is easy to get wrong. A rule dead-letter queue on its own catches nothing when the handler throws: Lambda retries, then drops the event. The failure destination record includes the original event, the error type and the stack trace, which a plain dead-letter queue does not.

### Cutover from direct calls

Moving an existing endpoint that calls inventory, notification and fulfillment inline, one consumer at a time:

1. Add the outbox table and write the outbox row in the transaction you already have. Nothing consumes it yet, so nothing changes.
2. Deploy the relay and the bus. Events flow, with no rules attached.
3. Add one consumer, for example inventory. Keep the direct inline call in place.
4. Compare the two for a day. The consumer logs what it would do, and you diff that against what the direct call did.
5. Remove the direct call for that consumer only.
6. Repeat from step 3 for the next consumer.

Each consumer has its own rule, so you can disable one by setting its rule `State` to `DISABLED` without touching the others.

### Volume

A one-minute poll suits a steady trickle of events. At higher volume, or when you want lower latency, replace the polling relay with change data capture: AWS DMS reads the Postgres write-ahead log into Amazon Kinesis Data Streams, and an EventBridge Pipe forwards to the same bus. The writer, the tables, and all three consumers stay exactly as they are.

If your system of record is Amazon DynamoDB rather than a relational database, see the [outbox pattern with Amazon DynamoDB and Amazon EventBridge](https://serverlessland.com/patterns/dynamodb-streams-to-eventbridge-outbox-pattern), which starts from DynamoDB Streams.

### Cost note

The relay schedule polls every minute, which keeps the cluster awake. `MinCapacity` is 0 so the cluster pauses after five minutes of inactivity, but that only happens once the schedule is disabled or the stack is deleted. Delete the stack when you finish testing.

## Testing

1. Place an order. Use the `PlaceOrderFunctionName` output:
    ```bash
    aws lambda invoke --function-name ENTER_PLACE_ORDER_FUNCTION_NAME \
      --cli-binary-format raw-in-base64-out \
      --payload '{"customer_id": "customer-001", "amount": "49.99", "items": ["sku-1", "sku-2"]}' \
      response.json && cat response.json
    ```

    The response contains the order id and the outbox row id:
    ```json
    {"order_id": "...", "outbox_id": "...", "event_type": "OrderPlaced"}
    ```

2. Wait for the schedule, or run the relay immediately. Use the `RelayFunctionName` output:
    ```bash
    aws lambda invoke --function-name ENTER_RELAY_FUNCTION_NAME response.json && cat response.json
    ```

    It reports how many rows it published:
    ```json
    {"published": 1}
    ```

3. Check that all three consumers ran. Each logs a single JSON line:
    ```bash
    aws logs tail /aws/lambda/ENTER_INVENTORY_FUNCTION_NAME --since 5m
    ```

    ```json
    {"consumer": "inventory", "event_id": "...", "order_id": "...", "status": "processed"}
    ```

4. Confirm the relay is idempotent. Run it again with no new orders:
    ```bash
    aws lambda invoke --function-name ENTER_RELAY_FUNCTION_NAME response.json && cat response.json
    ```

    The rows are already marked sent, so nothing is republished:
    ```json
    {"published": 0}
    ```

5. Confirm the consumers are idempotent. Replay the same event straight to the bus, using the `EventBusName` output and the `event_id` from step 1:
    ```bash
    aws events put-events --entries '[{
      "EventBusName": "ENTER_EVENT_BUS_NAME",
      "Source": "orders.service",
      "DetailType": "OrderPlaced",
      "Detail": "{\"event_id\": \"ENTER_OUTBOX_ID\", \"aggregate_id\": \"ENTER_ORDER_ID\", \"data\": {}}"
    }]'
    ```

    The consumers recognise the outbox row id and do no work twice:
    ```json
    {"consumer": "inventory", "event_id": "...", "status": "duplicate_skipped"}
    ```

6. Inspect the tables directly with the Data API, using the `ClusterArn` and `SecretArn` outputs:
    ```bash
    aws rds-data execute-statement \
      --resource-arn ENTER_CLUSTER_ARN \
      --secret-arn ENTER_SECRET_ARN \
      --database orders_db \
      --sql "SELECT id, event_type, sent_at FROM outbox ORDER BY created_at" \
      --format-records-as JSON \
      --query formattedRecords --output text
    ```

7. Confirm a failing consumer lands in its dead-letter queue. Send an event with an `event_id` that is not a UUID, so the handler raises:
    ```bash
    aws events put-events --entries '[{
      "EventBusName": "ENTER_EVENT_BUS_NAME",
      "Source": "orders.service",
      "DetailType": "OrderPlaced",
      "Detail": "{\"event_id\": \"not-a-valid-uuid\", \"aggregate_id\": \"x\", \"data\": {}}"
    }]'
    ```

    Lambda retries twice, then sends the invocation record to the queue. After about five minutes, read it with the `InventoryDlqUrl` output:
    ```bash
    aws sqs receive-message --queue-url ENTER_INVENTORY_DLQ_URL --max-number-of-messages 1
    ```

    The record names the condition, the number of attempts and the original event:
    ```json
    {
      "requestContext": {"condition": "RetriesExhausted", "approximateInvokeCount": 3},
      "responsePayload": {"errorType": "DatabaseErrorException"}
    }
    ```

### Example event

The relay publishes this to the bus. The `event_id` is the outbox row id, which is what makes the consumers idempotent:

```json
{
  "event_id": "8d5f2c1a-0b3e-4a7d-9c42-6f1b8e0a7d13",
  "aggregate_id": "2b9a7e44-5c81-4f16-ae3d-91c70b2d4f85",
  "occurred_at": "2026-01-15 10:04:12.418233+00",
  "data": {
    "order_id": "2b9a7e44-5c81-4f16-ae3d-91c70b2d4f85",
    "customer_id": "customer-001",
    "amount": "49.99",
    "items": ["sku-1", "sku-2"]
  }
}
```

## Cleanup
 
1. Delete the stack
    ```bash
    sam delete --stack-name STACK_NAME
    ```
1. Confirm the stack has been deleted
    ```bash
    aws cloudformation list-stacks --query "StackSummaries[?contains(StackName,'STACK_NAME')].StackStatus"
    ```
----
Copyright 2025 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
