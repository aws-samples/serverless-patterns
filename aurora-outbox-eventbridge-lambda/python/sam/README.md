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
* A default Amazon VPC in the Region you deploy to. Aurora places the cluster in the default DB subnet group.
* The template pins Aurora PostgreSQL 17.7. The RDS Data API is available from a minimum minor version of each major version, for example 17.4 for Aurora PostgreSQL 17, and 13.11, 14.8, 15.3, 16.1 and 18.3 for the others. Check [supported Regions and engine versions](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Concepts.Aurora_Fea_Regions_DB-eng.Feature.Data_API.html) before changing it, because the minimums differ by Region.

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

    A CloudFormation custom resource creates the `orders`, `outbox` and `processed_events` tables during the deployment, so there is no follow-up step. To re-apply the schema later, invoke the schema function with the `SchemaFunctionName` output:
    ```bash
    aws lambda invoke --function-name ENTER_SCHEMA_FUNCTION_NAME response.json && cat response.json
    ```

## How it works

The cluster holds three tables, created during deployment by the schema function:

* `orders` stands in for your business table.
* `outbox` holds one row per event, with a `sent_at` column that is null until the relay publishes it.
* `processed_events` records which consumer has handled which outbox row id.

`PlaceOrderFunction` opens a transaction, inserts the order, inserts the outbox row, and commits. Both rows become visible at the same moment, so an order can never exist without its event, and no call to EventBridge happens inside the transaction where it could fail halfway.

`RelayFunction` runs on an Amazon EventBridge Scheduler schedule, every minute by default. It selects unsent rows with `FOR UPDATE SKIP LOCKED`, which locks the rows it claims and skips rows another run already holds, so two overlapping relays never publish the same row. It calls `PutEvents` in batches of 10, then sets `sent_at` and commits.

Publishing happens before the commit. If the commit fails after a successful publish, the rows stay unsent and go out again on the next run. Delivery is therefore at-least-once, which is why each consumer is idempotent: it inserts the outbox row id into `processed_events` with `ON CONFLICT DO NOTHING` and skips the event when the insert affects no rows.

The claim and the work share one transaction, and that detail matters. Committing the claim first and then doing the work would mean a failure leaves the claim behind, so every Lambda retry reports a duplicate, returns successfully, and the work is silently dropped instead of reaching the failure destination. Rolling back releases the claim so the retry does the work for real.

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

A one-minute poll suits a steady trickle of events. At higher volume, or when you want lower latency, replace the polling relay with change data capture: AWS Database Migration Service reads the Postgres write-ahead log into Amazon Kinesis Data Streams, and an Amazon EventBridge Pipes pipe forwards to the same bus. The writer, the tables, and all three consumers stay exactly as they are.

If your system of record is Amazon DynamoDB rather than a relational database, see the [outbox pattern with Amazon DynamoDB and Amazon EventBridge](https://serverlessland.com/patterns/dynamodb-streams-to-eventbridge-outbox-pattern), which starts from DynamoDB Streams.

### Rows EventBridge rejects

`PutEvents` can reject individual entries while accepting the rest of the batch. The relay records rejections per row instead of failing the batch, because one permanently bad row would otherwise roll back every run, hold up the newer rows behind it, and republish the good rows from its batch every minute.

A rejected row keeps `sent_at` null, has `attempts` incremented and `last_error` set, and is retried on later runs until `attempts` reaches `MAX_ATTEMPTS` (5 by default). After that the relay leaves it alone so the queue keeps moving. Find those rows with:

```bash
aws rds-data execute-statement \
  --resource-arn ENTER_CLUSTER_ARN \
  --secret-arn ENTER_SECRET_ARN \
  --database orders_db \
  --sql "SELECT id, event_type, attempts, last_error FROM outbox WHERE sent_at IS NULL AND attempts >= 5" \
  --format-records-as JSON \
  --query formattedRecords --output text
```

Fix the cause, then set `attempts` back to 0 to let the relay pick the row up again.

### Event and payload size

Two limits bound how much an outbox row can carry, and the relay respects both:

* [`PutEvents`](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-putevents.html#eb-putevent-size) takes at most 10 entries, and the whole request must stay under 1 MB. That limit is on the request rather than on one entry, so the relay packs a batch by total size as well as by count. A row whose own entry would fill a request is rejected without being sent, because it can never succeed.
* The RDS Data API returns at most 1 MB per result set. With large payloads, lower `BATCH_SIZE` so a batch of outbox rows fits.

If events need to carry more than that, keep the payload small and store the bulk elsewhere, for example in Amazon S3 with a pointer in the event. That is the claim check pattern.

### Logs

Each function writes to a log group declared in the template, so the logs expire on their own and are deleted with the stack rather than left behind. `LogRetentionInDays` sets the period. The groups are named after the stack rather than the generated function name: `/aws/lambda/STACK_NAME-schema`, `-place-order`, `-relay`, `-inventory`, `-notification` and `-fulfillment`.

Deleting the stack invokes the schema function one last time, for the custom resource's `Delete`. Lambda writes that invocation's logs asynchronously, so they occasionally arrive after CloudFormation has removed the log group, which recreates an empty `/aws/lambda/STACK_NAME-schema`. If you see it after a delete, remove it with:

```bash
aws logs delete-log-group --log-group-name /aws/lambda/STACK_NAME-schema
```

### Cost note

`MinCapacity` is 0, so Aurora Serverless v2 can pause after five minutes without connections and then bills for storage only. The relay schedule calls the database every minute, so the cluster never reaches those five idle minutes and does not auto-pause. While the stack exists with the schedule enabled, the cluster bills for ACU-hours around the clock, even when no orders arrive. See [Amazon Aurora pricing](https://aws.amazon.com/rds/aurora/pricing/) for the ACU-hour rate in your Region.

To stop that, delete the stack when you finish testing. To keep the stack but let the cluster pause, turn the schedule off and invoke the relay by hand when you need it:

```bash
sam deploy --parameter-overrides RelayScheduleState=DISABLED
```

Deploy again with `RelayScheduleState=ENABLED` to turn it back on.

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

    It reports how many rows it published, and how many EventBridge rejected:
    ```json
    {"published": 1, "rejected": 0}
    ```

3. Check that all three consumers ran. Each logs a single JSON line. The template names each log group after the stack, so substitute your stack name:
    ```bash
    aws logs tail /aws/lambda/STACK_NAME-inventory --since 5m
    ```

    The other two are `STACK_NAME-notification` and `STACK_NAME-fulfillment`. The `InventoryFunctionName`, `NotificationFunctionName` and `FulfillmentFunctionName` outputs give the function names themselves.

    ```json
    {"consumer": "inventory", "event_id": "...", "order_id": "...", "status": "processed"}
    ```

4. Confirm the relay is idempotent. Run it again with no new orders:
    ```bash
    aws lambda invoke --function-name ENTER_RELAY_FUNCTION_NAME response.json && cat response.json
    ```

    The rows are already marked sent, so nothing is republished:
    ```json
    {"published": 0, "rejected": 0}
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
    The template sets `DeletionPolicy: Delete` on the Aurora cluster, so no final snapshot is kept.
1. Deleting the stack can leave an empty `/aws/lambda/STACK_NAME-schema` log group behind, as described in [Logs](#logs). If it exists, delete it:
    ```bash
    aws logs delete-log-group --log-group-name /aws/lambda/STACK_NAME-schema
    ```
1. Confirm the stack has been deleted
    ```bash
    aws cloudformation list-stacks --query "StackSummaries[?contains(StackName,'STACK_NAME')].StackStatus"
    ```
----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
