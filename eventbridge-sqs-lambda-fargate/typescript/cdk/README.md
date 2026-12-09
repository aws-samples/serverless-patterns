# Amazon EventBridge to Amazon SQS background jobs with AWS Lambda and AWS Fargate

This pattern routes background jobs from a custom Amazon EventBridge bus to two consumers and picks between them by job size. Short jobs go to an Amazon SQS queue that an AWS Lambda function drains through an event source mapping. Jobs too large or too slow for Lambda go to a second queue that an AWS Fargate task drains, scaling up from zero on queue depth. Two EventBridge rules read the same field, `detail.sizeBytes`, so the boundary between the two consumers lives in the infrastructure rather than inside a function.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/eventbridge-sqs-lambda-fargate-typescript-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. This pattern creates a VPC with a NAT gateway, which bills for every hour the stack exists whether or not a job runs, so run `cdk destroy` when you finish testing. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git) installed
* [Node.js](https://nodejs.org/en/download/) installed
* [AWS CDK](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html) installed (`npm install -g aws-cdk`)
* [Docker](https://docs.docker.com/get-docker/) installed and running. The CDK builds the AWS Fargate worker's container image locally and pushes it to Amazon ECR during deployment.

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ```
    git clone https://github.com/aws-samples/serverless-patterns
    ```
1. Change directory to the pattern directory:
    ```
    cd serverless-patterns/eventbridge-sqs-lambda-fargate/typescript/cdk
    ```
1. Install the project dependencies:
    ```
    npm install
    ```
1. If you have not used the AWS CDK in this account and Region before, bootstrap it:
    ```
    cdk bootstrap
    ```
1. Deploy the stack:
    ```
    cdk deploy
    ```
1. Note the outputs from the deployment process. They contain the event bus name, the two queue URLs and the two log groups, which the Testing section uses.

## How it works

A producer publishes a job event to the custom event bus. This pattern starts at the bus and deliberately leaves the producer out, so any `PutEvents` caller works.

Two rules on the bus divide the jobs:

* The **short-job rule** matches `detail.sizeBytes` of 104,857,600 (100 MiB) or fewer and sends the event to the short-job queue. An event source mapping delivers batches of up to ten messages to a Lambda function.
* The **oversize-job rule** matches anything larger, and sends the event to the oversize-job queue. An Amazon ECS service running on AWS Fargate polls that queue.

### Where the boundary lives

`SIZE_SPLIT_BYTES` in `lib/eventbridge-sqs-lambda-fargate-stack.ts` is the whole decision. EventBridge [numeric matching](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-create-pattern-operators.html) compares the field, so no code runs to choose a consumer and the two rules cannot disagree with each other.

The two patterns never both match. Where the size is ambiguous, the oversize lane takes it, because Fargate can run a job of any size while Lambda cannot:

| `detail.sizeBytes` | Lane |
| --- | --- |
| `0` to the split | Lambda |
| above the split | Fargate |
| field absent, matched by `{ "exists": false }` | Fargate |
| a JSON string such as `"524288000"`, matched by `{ "wildcard": "*" }` | Fargate |
| `null` or negative | neither, not delivered |

The wildcard expression matters more than it looks: EventBridge numeric matching only applies to JSON numbers, so a producer that stringifies the size would otherwise match neither rule and the event would go nowhere. A `null` or negative size still matches neither, so validate that field at the producer rather than relying on a rule to catch it.

Pick your own threshold by asking where a job stops fitting comfortably inside a Lambda invocation. Lambda allows up to 10,240 MB of memory, 10,240 MB of ephemeral `/tmp` storage and a timeout of [1,800 seconds](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html), so a job that streams tens of gigabytes or holds a worker for hours belongs on Fargate however the code is written.

### The Lambda lane

The [event source mapping](https://docs.aws.amazon.com/lambda/latest/dg/with-sqs.html) is where this lane is tuned:

* `reportBatchItemFailures` turns on [partial batch responses](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-errorhandling.html). The handler returns the message IDs that failed, and Amazon SQS makes only those visible again. Without it, one bad message sends its whole batch back and every message that already succeeded is processed a second time.
* `maxConcurrency` caps how many invocations the mapping runs at once, so a burst of queued jobs cannot consume the account's whole concurrency pool and throttle other functions. Valid values are 2 to 1000.
* The queue's visibility timeout is six times the function timeout, which is the AWS guidance for an SQS event source: the extra time lets Lambda retry a batch if the function is throttled while processing a previous one.
* A dead-letter queue takes messages that still fail after five receives, the minimum AWS recommends for a queue read by Lambda.

Messages can be delivered more than once, so the handler must tolerate seeing the same job twice.

### The Fargate lane

Amazon ECS has no event source mapping, so the worker does the polling itself: long-poll the queue, run the job, then delete the message. It deletes only after the job succeeds, so a task that dies mid-job leaves the message to become visible again once the visibility timeout expires.

The service starts at zero tasks and scales on queue depth. It uses two policies, because "should I add a task" and "may I remove the last one" are different questions, and getting either wrong on a long job is expensive.

**Scaling out** watches `ApproximateNumberOfMessagesVisible`, which counts work nothing has picked up yet. It sets an exact capacity rather than adding a task: one task while fewer than five messages are waiting, two beyond that. That matters because Amazon SQS publishes queue metrics with a lag of several minutes, so the alarm stays in ALARM for a while after a task has actually taken the work. An "add one task" policy fires again on that stale signal and over-provisions; "make it exactly this many tasks" lands on the same count however often it repeats.

**Scaling in** watches `ApproximateNumberOfMessagesVisible + ApproximateNumberOfMessagesNotVisible` instead, and this is the one that protects a long job. A message being processed is not visible, so a task that picks up the last job makes the queue look empty. Scaling in on visible messages alone would take the service to zero and stop the task mid-job, which is exactly the job this lane exists to run. Counting in-flight messages keeps the task alive until the work is genuinely done.

The worker also handles `SIGTERM`, so a scale-in that does happen lets it finish the job in hand, and the container's stop timeout is raised to 120 seconds, the longest AWS Fargate allows, from the 30-second default. That is a grace period rather than a guarantee, which is why the scale-in metric, not the signal handler, is what keeps a long job safe.

Tasks run in private subnets with no public IP address and no inbound security group rules. The worker only makes outbound calls, so it needs no listener.

The container image is pinned to `linux/amd64` to match the task's `X86_64` runtime platform. Without pinning, the CDK builds for whatever architecture the deploying machine has, and an image built on an Apple silicon or Graviton machine stops with an exec format error.

## Testing

Capture the stack outputs:

```bash
export STACK=EventbridgeSqsLambdaFargateStack
BUS=$(aws cloudformation describe-stacks --stack-name $STACK \
  --query "Stacks[0].Outputs[?OutputKey=='EventBusName'].OutputValue" --output text)
SMALL_LOGS=$(aws cloudformation describe-stacks --stack-name $STACK \
  --query "Stacks[0].Outputs[?OutputKey=='SmallJobLogGroup'].OutputValue" --output text)
LARGE_LOGS=$(aws cloudformation describe-stacks --stack-name $STACK \
  --query "Stacks[0].Outputs[?OutputKey=='LargeJobLogGroup'].OutputValue" --output text)
CLUSTER=$(aws cloudformation describe-stacks --stack-name $STACK \
  --query "Stacks[0].Outputs[?OutputKey=='ClusterName'].OutputValue" --output text)
```

### 1. A short job runs on AWS Lambda

Publish a 1 MiB job:

```bash
aws events put-events --entries "[{
  \"EventBusName\": \"$BUS\",
  \"Source\": \"jobs.ingest\",
  \"DetailType\": \"job.submitted\",
  \"Detail\": \"{\\\"jobId\\\":\\\"small-001\\\",\\\"sizeBytes\\\":1048576}\"
}]"
```

`FailedEntryCount` should be `0`. After about 20 seconds, read the function's log group:

```bash
aws logs filter-log-events --log-group-name "$SMALL_LOGS" \
  --start-time $(( ($(date +%s) - 300) * 1000 )) \
  --query 'events[].message' --output text
```

The log shows the job was handled by the Lambda lane:

```json
{"message":"processed short job on AWS Lambda","jobId":"small-001","sizeBytes":1048576}
```

### 2. An oversize job, and a job of unknown size, run on AWS Fargate

Publish a 500 MiB job and a job with no `sizeBytes` field:

```bash
aws events put-events --entries "[
 {\"EventBusName\":\"$BUS\",\"Source\":\"jobs.ingest\",\"DetailType\":\"job.submitted\",\"Detail\":\"{\\\"jobId\\\":\\\"large-001\\\",\\\"sizeBytes\\\":524288000}\"},
 {\"EventBusName\":\"$BUS\",\"Source\":\"jobs.ingest\",\"DetailType\":\"job.submitted\",\"Detail\":\"{\\\"jobId\\\":\\\"unknown-001\\\"}\"}
]"
```

Both go to the oversize queue, so the Lambda log group stays unchanged. Watch the service scale up from zero. This takes a few minutes, because the scaling alarm needs a datapoint before it fires:

```bash
SERVICE=$(aws ecs list-services --cluster $CLUSTER --query 'serviceArns[0]' --output text)
aws ecs describe-services --cluster $CLUSTER --services $SERVICE \
  --query 'services[0].[desiredCount,runningCount]' --output text
```

Once a task has run, read the worker's log group:

```bash
aws logs filter-log-events --log-group-name "$LARGE_LOGS" \
  --start-time $(( ($(date +%s) - 900) * 1000 )) \
  --query 'events[].message' --output text
```

Both jobs were handled by the Fargate lane, and the job with no size reported is logged as `unknown`:

```json
{"message":"processing oversize job on AWS Fargate","jobId":"large-001","sizeBytes":524288000}
{"message":"finished oversize job","jobId":"large-001"}
{"message":"processing oversize job on AWS Fargate","jobId":"unknown-001","sizeBytes":"unknown"}
{"message":"finished oversize job","jobId":"unknown-001"}
```

Once the backlog clears, including anything still in flight, the policy scales the service back to zero and the worker logs `received SIGTERM, draining` before it stops.

### 3. One bad message does not resend its batch

Send a valid job and an invalid one straight to the short-job queue, so both arrive in the same batch:

```bash
SMALL_QUEUE=$(aws cloudformation describe-stacks --stack-name $STACK \
  --query "Stacks[0].Outputs[?OutputKey=='SmallJobQueueUrl'].OutputValue" --output text)

aws sqs send-message-batch --queue-url "$SMALL_QUEUE" --entries '[
 {"Id":"ok","MessageBody":"{\"detail\":{\"jobId\":\"batch-ok\",\"sizeBytes\":1000}}"},
 {"Id":"bad","MessageBody":"{\"detail\":{\"jobId\":\"batch-bad\",\"sizeBytes\":999999999}}"}
]'
```

The invalid job claims a size above the split, which the handler rejects as a safety net. In the function's log group, `batch-ok` appears once while `batch-bad` appears once per receive. The successful message is not reprocessed, which is what `reportBatchItemFailures` buys. Once `batch-bad` has been received more times than the queue's `maxReceiveCount` of 5, it moves to the dead-letter queue. Each retry waits out the 180-second visibility timeout, so allow around 15 minutes:

```bash
DLQ=$(aws sqs list-queues --queue-name-prefix "$STACK-SmallJobDlq" \
  --query 'QueueUrls[0]' --output text)
aws sqs get-queue-attributes --queue-url "$DLQ" \
  --attribute-names ApproximateNumberOfMessages \
  --query 'Attributes.ApproximateNumberOfMessages' --output text
```

### Testing the function directly

To invoke the Lambda function from the console or CLI, use an Amazon SQS event whose `body` is the EventBridge event, which is what the rule delivers:

```json
{
  "Records": [
    {
      "messageId": "059f36b4-87a3-44ab-83d2-661975830a7d",
      "receiptHandle": "AQEBwJnKyrHigUMZj6rYigCgxlaS3SLy0a",
      "body": "{\"version\":\"0\",\"id\":\"b365fcbf-1b8b-ecd0-8e63-de2819a36748\",\"detail-type\":\"job.submitted\",\"source\":\"jobs.ingest\",\"detail\":{\"jobId\":\"small-002\",\"sizeBytes\":2048}}",
      "attributes": {
        "ApproximateReceiveCount": "1",
        "SentTimestamp": "1545082649183",
        "SenderId": "EXAMPLE_SENDER_ID",
        "ApproximateFirstReceiveTimestamp": "1545082649185"
      },
      "messageAttributes": {},
      "md5OfBody": "e4e68fb7bd0e697a0ae8f1bb342846b3",
      "eventSource": "aws:sqs",
      "eventSourceARN": "arn:aws:sqs:us-east-2:123456789012:small-job-queue",
      "awsRegion": "us-east-2"
    }
  ]
}
```

Save that as `event.json`, then invoke the function. The CDK shortens generated names, so read the name from the stack rather than guessing it:

```bash
FUNCTION=$(aws cloudformation describe-stack-resources --stack-name $STACK \
  --query "StackResources[?ResourceType=='AWS::Lambda::Function'].PhysicalResourceId" \
  --output text)

aws lambda invoke --function-name "$FUNCTION" --invocation-type RequestResponse \
  --payload fileb://event.json output.txt && cat output.txt
```

A successful run returns `{"batchItemFailures":[]}`.

## Related patterns

* [dynamodb-streams-to-eventbridge-outbox-pattern](../../../dynamodb-streams-to-eventbridge-outbox-pattern) publishes events onto a bus from a database, which is the producer side this pattern starts from.
* [eventbridge-sqs](../../../eventbridge-sqs) is the same bus-to-queue hop on its own, in several languages and frameworks.
* [eventbridge-sqs-ecs](../../../eventbridge-sqs-ecs) runs Amazon ECS tasks from a queue without a Lambda lane or a size split.
* [eventbridge-pipes-sqs-to-ecs-task](../../../eventbridge-pipes-sqs-to-ecs-task) starts a task per message with EventBridge Pipes instead of a polling worker.
* [fargate-sqs](../../../fargate-sqs) covers the Fargate-to-queue half in more depth.

## Cleanup

1. Delete the stack
    ```bash
    cdk destroy
    ```
1. Confirm the stack has been deleted
    ```bash
    aws cloudformation list-stacks --query "StackSummaries[?contains(StackName,'EventbridgeSqsLambdaFargateStack')].StackStatus"
    ```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
