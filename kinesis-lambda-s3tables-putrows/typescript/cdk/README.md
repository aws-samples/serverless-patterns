# Amazon Kinesis Data Streams to Amazon S3 Tables with AWS Lambda and the PutRows API

This pattern streams JSON events from Amazon Kinesis Data Streams into an Apache Iceberg table in Amazon S3 Tables. An AWS Lambda event source mapping hands each batch of records to a short TypeScript function, which sends the batch to the S3 Tables PutRows API as newline-delimited JSON. S3 Tables validate every row against the table schema, buffer the accepted rows, write them into Parquet files and commit them as Iceberg snapshots, so there is no ingestion job, compaction job or catalog integration to run for the writes. Rows that do not match the schema go to an Amazon Simple Queue Service (Amazon SQS) queue with the error message, and the valid rows of the same batch are still written.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/kinesis-lambda-s3tables-putrows-typescript-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured. The Testing section uses `aws s3tables get-table-metadata-location`, so use a current version of AWS CLI version 2.
* [Git](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git) installed
* [Node.js](https://nodejs.org/en/download/) 22 or later installed, the minimum of the AWS CDK CLI that `npm install` resolves
* [AWS CDK v2](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html), with your account and Region bootstrapped (`npx cdk bootstrap`). The commands below use `npx cdk`, which runs the CDK CLI version this project installs, so no global install is needed.
* [jq](https://jqlang.org/download/) installed
* Optional: [DuckDB](https://duckdb.org/docs/installation/) installed, to read the rows in Testing step 4

## Supported Regions

PutRows is available in the Regions listed under Considerations and limitations on the [Setting up PutRows](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-putrows-setting-up.html) page, including us-east-1, us-west-2 and eu-central-1. The stack takes its Region from your CLI configuration and does not check it, so deploy it only in a Region on that list. The pattern was tested in us-west-2.

## Deployment Instructions

1. Clone the repository:
    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    cd serverless-patterns/kinesis-lambda-s3tables-putrows/typescript/cdk
    ```

2. Install dependencies and type-check:
    ```bash
    npm install
    npm run build
    ```

3. Deploy the stack. Run `npx cdk bootstrap` first if the account and Region have never been used with the AWS CDK:
    ```bash
    npx cdk deploy
    ```

4. Note the stack outputs: `StreamName`, `TableBucketArn`, `NamespaceName`, `TableName`, `TableArn`, `QuarantineQueueUrl` and `WriterLogGroupName`.

## How it works

1. A producer puts JSON events on the stream, one JSON object per record. The table `streaming.events` has the columns `event_id` (string, required), `event_type` (string, required), `amount` (double) and `event_time` (timestamptz, required).
2. The event source mapping invokes the function with up to 100 records, after waiting up to 5 seconds to fill the batch. Lambda also ends a batch at 6 MB ([Kinesis event source mapping](https://docs.aws.amazon.com/lambda/latest/dg/with-kinesis.html)), so one PutRows request stays far below the 50 MiB [request payload quota](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-regions-quotas.html#s3-tables-putrows-quotas), even with records of 1 MiB.
3. The function decodes each record and checks that it is a JSON object; a record that is not goes straight to the queue. It sends the producer's original text, with any line breaks between tokens replaced by spaces, so a record with line breaks cannot turn into several rows and PutRows gets the producer's numbers and keys unchanged. The function then sends the batch in one PutRows request to the table ARN. It bundles the AWS SDK for JavaScript v3 from `package.json`, because the SDK in the Lambda runtime may not include this new API yet.
4. PutRows validates every row and rejects the whole request with HTTP 400 if one row does not match the schema (`SchemaValidationException`) or the request is malformed (`ValidationException`, `BadRequestException`). The docs say not to resend such a request unchanged, so the function treats every 400 as a row error: it splits the batch in halves until each failing row is alone, writes the valid parts, and sends each failing row to the queue with the error, the partition key and the sequence number.
5. Throttling, server errors, access denied and conflict errors are not row errors. The SDK retries 429, 500 and 503 errors first. If the error remains, the function reports the first record that is not yet written or queued as a batch item failure, so Lambda retries from that record (up to 5 times, for records younger than 1 hour). After that Lambda discards the records and the on-failure destination puts the batch metadata (shard ID and sequence numbers, not the records) on the same queue.
6. S3 Tables commit the accepted rows as a new snapshot. The [PutRows overview](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-putrows.html) says the rows are queryable typically within a minute. Snapshot management is on because PutRows supports metadata files up to 45 MB.

## Important Notes

* The Amazon Kinesis Data Streams shard bills for every hour the stack exists, so run `cdk destroy` when you finish testing.
* PutRows is at-least-once and does not deduplicate retried requests ([Errors and retries](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-putrows-monitoring.html#s3-tables-putrows-errors-retries)). A retry after an accepted request writes the rows again, so give each event a unique `event_id` and deduplicate on it at query time. A retried batch can also queue an invalid row twice.
* Two managed paths also load a stream into S3 Tables. Amazon Data Firehose needs a Firehose stream and the [integration with AWS analytics services](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-integrating-firehose.html). Kinesis Data Streams [streaming tables](https://docs.aws.amazon.com/streams/latest/dev/data-delivery-st-about.html) need an on-demand stream, a schema in AWS Glue Schema Registry and an S3 dead-letter bucket that gets record identifiers, not records; they create a new table and deliver every 5 to 15 minutes. This pattern uses PutRows, which writes to any Iceberg table that has a schema, makes rows queryable within about a minute, works with a provisioned stream and keeps each rejected record in the queue.
* Column names are matched exactly, including case, and PutRows rejects a row with a field that is not a column of the table. AWS CloudFormation can change the table's `IcebergMetadata` only by replacing the table, so to change the schema of a table with data, follow the [schema change steps](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-putrows-monitoring.html#s3-tables-putrows-schema-changes-best-practices) with an Iceberg engine.
* PutRows has no AWS Identity and Access Management (IAM) action of its own. A role that calls it needs `s3tables:PutTableData`, `s3tables:GetTableData`, `s3tables:GetTableMetadataLocation` and `s3tables:UpdateTableMetadataLocation` on the table ARN.
* The pattern does not set up Amazon Athena or the integration with AWS analytics services. Testing reads the commit from the table metadata and, optionally, the rows through the S3 Tables Iceberg REST endpoint with DuckDB.

## Testing

Start every new shell with these variables. `summary` prints the Iceberg format version and the summary of the current snapshot from the table's metadata file:

```bash
STACK=KinesisLambdaS3tablesPutrowsStack
out() { aws cloudformation describe-stacks --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
STREAM=$(out StreamName); BUCKET_ARN=$(out TableBucketArn); NAMESPACE=$(out NamespaceName); TABLE=$(out TableName)
QUEUE_URL=$(out QuarantineQueueUrl); LOG_GROUP=$(out WriterLogGroupName)
summary() {
  aws s3 cp "$(aws s3tables get-table-metadata-location --table-bucket-arn "$BUCKET_ARN" --namespace "$NAMESPACE" \
    --name "$TABLE" --query metadataLocation --output text)" - | jq '{"format-version": .["format-version"],
    snapshot: ([.["current-snapshot-id"] as $id | (.snapshots // [])[] | select(.["snapshot-id"] == $id)
    | .summary | {operation, "added-records", "total-records"}] | first // "none yet")}'
}
put() { aws kinesis put-records --stream-name "$STREAM" --cli-binary-format raw-in-base64-out \
  --records file:///tmp/putrows-records.json --query FailedRecordCount --output text; }
```

1. Put three valid events on the stream. Expected: `0` (no failed records).
    ```bash
    RUN=$(date +%s); NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    jq -n --arg run "$RUN" --arg now "$NOW" '[range(1;4) | {event_id: "\($run)-\(.)", event_type: "click",
      amount: (. + 0.5), event_time: $now}] | map({PartitionKey: $run, Data: tojson})' > /tmp/putrows-records.json
    put
    ```

2. Wait for the commit and read the snapshot summary:
    ```bash
    sleep 60; summary
    ```
   Expected: `format-version` 2 and a snapshot with `operation` `append`. On the first run `added-records` and `total-records` are `"3"`. If the snapshot reads `none yet`, run `summary` again after a few seconds: on a new table the first commit can take longer than a minute.

3. Put one invalid event between two valid ones in the same request. `amount` is a string that is not a number, so PutRows rejects the request that contains it:
    ```bash
    RUN=$(date +%s); NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    jq -n --arg run "$RUN" --arg now "$NOW" '[{event_id: "\($run)-4", event_type: "view", amount: 4.5, event_time: $now},
      {event_id: "\($run)-5", event_type: "view", amount: "abc", event_time: $now},
      {event_id: "\($run)-6", event_type: "view", amount: 6.5, event_time: $now}] | map({PartitionKey: $run, Data: tojson})' \
      > /tmp/putrows-records.json
    put
    for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
      m=$(aws sqs receive-message --queue-url "$QUEUE_URL" --wait-time-seconds 20 --max-number-of-messages 10 \
        --visibility-timeout 300 --query 'Messages[].Body' --output text | tr '\t' '\n' | grep "$RUN")
      [ -n "$m" ] && break
    done; echo "$m" | sort -u
    sleep 60; summary
    ```
   The queue also keeps the messages of earlier runs, so the loop reads it until it finds the message of this run and hides the messages it read for 5 minutes.
   Expected: `0` failed records, then a queue message with the `sequenceNumber` and `partitionKey` of the invalid record, an `error` that starts with `SchemaValidationException` and the record in `data` (the first 100,000 characters). The snapshot summary shows `total-records` 2 higher than in step 2, because the two valid events of the same request were written.

4. Optional: read the rows through the S3 Tables Iceberg REST endpoint with DuckDB and your AWS CLI credentials. Expected: the newest rows include the five valid events from steps 1 and 3, and not the event with `amount` `"abc"`. DuckDB prints `event_time` in your local time zone.
    ```bash
    REGION=$(echo "$BUCKET_ARN" | cut -d: -f4)
    duckdb -c "INSTALL aws; INSTALL iceberg; LOAD aws; LOAD iceberg;
      CREATE SECRET (TYPE s3, PROVIDER credential_chain, REGION '$REGION');
      ATTACH '$BUCKET_ARN' AS s3t (TYPE iceberg, ENDPOINT_TYPE s3_tables);
      SELECT event_id, event_type, amount, event_time FROM s3t.$NAMESPACE.$TABLE ORDER BY event_id DESC LIMIT 10;"
    ```

5. If no rows arrive, read the function logs:
    ```bash
    aws logs tail "$LOG_GROUP" --since 30m
    ```

## Cleanup

1. Run `summary` from Testing until `total-records` includes your last events, because S3 Tables [block some table changes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-putrows-setting-up.html) while accepted rows are not committed yet. Then delete the stack. This deletes the table and its data, the namespace, the table bucket, the stream, the queue and its messages, the function and its log group:
    ```bash
    npx cdk destroy
    rm -f /tmp/putrows-records.json
    ```

2. Confirm the stack is gone with `aws cloudformation describe-stacks --stack-name KinesisLambdaS3tablesPutrowsStack`. Expected: a `does not exist` error.

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
