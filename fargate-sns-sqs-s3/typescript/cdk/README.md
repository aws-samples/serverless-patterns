# AWS Fargate to Amazon SNS to Amazon SQS with Amazon S3 for large order payloads

This pattern deploys two TypeScript services on AWS Fargate that exchange purchase orders through Amazon Simple Notification Service (Amazon SNS) and Amazon Simple Queue Service (Amazon SQS). Purchase orders can have thousands of lines, and the SNS topic accepts messages of up to 256 KiB. The order service publishes small orders inline. It stores large ones in Amazon Simple Storage Service (Amazon S3) and sends a reference through SNS instead. The notification service resolves the reference before its handler runs, so the handler code is the same for both. The [eventing-framework](https://github.com/mcking-07/eventing-framework) library does the size check, the upload and the lookup.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/fargate-sns-sqs-s3-typescript-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git) installed
* [jq](https://jqlang.org/download/) installed, to build the test orders
* [Node.js](https://nodejs.org/en/download/) 22 or later installed, the minimum of the AWS CDK CLI that `npm install` resolves
* [AWS CDK v2](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html), with your account and Region bootstrapped (`npx cdk bootstrap`). The commands below use `npx cdk`, which runs the CDK CLI version this project installs.
* [Docker](https://docs.docker.com/get-docker/) or [Finch](https://github.com/runfinch/finch) running, to build the two container images during `cdk deploy`. The tasks run on ARM64, so the images are built for `linux/arm64`. On an x86 machine this needs QEMU emulation, which Docker Desktop includes. For Finch, set `CDK_DOCKER=finch`.

## Deployment Instructions

1. Clone the repository:
    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    cd serverless-patterns/fargate-sns-sqs-s3/typescript/cdk
    ```

2. Install dependencies and type-check the code:
    ```bash
    npm install
    npm run build
    ```

3. Deploy the stack. Run `npx cdk bootstrap` first if the account and Region have never been used with the AWS CDK:
    ```bash
    npx cdk deploy
    ```

4. Note the stack outputs: `OrderApiUrl`, `OrderTopicArn`, `PayloadBucketName`, `DeadLetterQueueUrl` and `NotificationServiceLogGroupName`.

## How it works

1. A purchase order sent as JSON to `POST /orders` on the Application Load Balancer reaches the order service. The service checks the order, assigns an ID, emits `OrderPlaced`, and answers `202 Accepted`. The publish runs in the background, so the response confirms that the order was accepted, not that it reached SNS.
2. The library measures the whole message, the body and its attributes. Up to the topic's 256 KiB limit it publishes the event inline. Above that it writes the payload to the S3 bucket and publishes `{"name":"OrderPlaced","pointer":"orderplaced/<uuid>"}` instead.
3. The topic delivers the message to an SQS queue with raw message delivery, so the message body is the published JSON, not the SNS envelope around it.
4. The notification service polls the queue. If the message has a `pointer`, the library reads the object from S3 before calling the handler. The handler logs the number of lines and the order total.
5. The library deletes the message after the handler succeeds. If the handler or the S3 read fails, the message becomes visible again after the 30-second visibility timeout. After 3 receives SQS moves it to the dead-letter queue.

## Important Notes

* SQS can deliver a message more than once. The handler here only logs, so make your own handlers idempotent, for example on the order ID.
* If the publish to SNS or the upload to S3 fails, the order service logs the error and the order is lost. Store the order in a database first if you cannot lose it.
* The VPC has public subnets and no NAT gateway to keep the cost low. The tasks get public IP addresses to pull their images and call the AWS APIs. The order service accepts traffic only from its load balancer, and the notification service accepts no inbound traffic. For production, run the tasks in private subnets with a NAT gateway or VPC endpoints.
* The load balancer listens on HTTP port 80 and is open to the internet, so anyone with the URL can create orders while the stack exists. Delete the stack when you finish testing.
* The bucket expires objects after 7 days, longer than the 4-day retention of the queues, so a message never points to an expired object.
* The order service rejects request bodies over 512 KiB, about 5,800 lines in the test format.

## Testing

Start every new shell with these variables:

```bash
STACK=FargateSnsSqsS3Stack
out() { aws cloudformation describe-stacks --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
API=$(out OrderApiUrl); TOPIC_ARN=$(out OrderTopicArn); BUCKET=$(out PayloadBucketName)
DLQ_URL=$(out DeadLetterQueueUrl); NOTIFICATION_LOGS=$(out NotificationServiceLogGroupName)
order() { jq -nc --argjson n "$1" '{lines: [range($n) | {sku: "SKU-\(. + 1)", description: "Wholesale restock item \(. + 1)", quantity: (. % 50 + 1), price: (. % 100 + 0.99)}]}'; }
place() { order "$1" | curl -s -w ' %{http_code}\n' -H 'content-type: application/json' --data-binary @- "$API/orders"; }
```

1. Place a small order with 5 lines. Expected: `202` and a JSON body with the order ID and `"lines":5`.
    ```bash
    place 5
    ```

2. Read the notification service logs and list the bucket:
    ```bash
    sleep 10
    aws logs tail "$NOTIFICATION_LOGS" --since 5m
    aws s3 ls "s3://$BUCKET" --recursive
    ```
   Expected: one log line for the order, and no objects in the bucket, because the event went inline:
    ```
    [+] order [<order-id>] placed with [5] lines, total [54.85]
    ```

3. Place a large order with 4,000 lines. The order serializes to about 360 KB, more than the topic accepts:
    ```bash
    place 4000
    sleep 10
    aws s3 ls "s3://$BUCKET" --recursive
    aws logs tail "$NOTIFICATION_LOGS" --since 1m
    ```
   Expected: `202`, one object of about 360 KB under `orderplaced/`, and this log line for the large order:
    ```
    [+] order [<order-id>] placed with [4000] lines, total [5982980.00]
    ```
   The handler got the full order from S3 through the same code as the small one.

4. Optional: publish a reference to an object that does not exist. The notification service fails to read it on each receive, and after 3 receives the message moves to the dead-letter queue. With a 30-second visibility timeout this takes about 2 minutes, so the loop checks every 10 seconds for up to 4 minutes:
    ```bash
    aws sns publish --topic-arn "$TOPIC_ARN" \
      --message '{"name":"OrderPlaced","pointer":"orderplaced/missing"}'
    for i in $(seq 24); do
      count=$(aws sqs get-queue-attributes --queue-url "$DLQ_URL" --attribute-names ApproximateNumberOfMessages --query Attributes.ApproximateNumberOfMessages --output text)
      [ "$count" != 0 ] && break
      sleep 10
    done
    echo "$count"
    ```
   Expected: `1`. The notification service logs show `processing failed for event [OrderPlaced]` three times, each just after an `AccessDenied` error from S3. S3 returns that instead of `NoSuchKey` because the task role cannot list the bucket.

## Cleanup

1. Delete the stack. This also deletes the queued messages, the service logs and the objects in the bucket:
    ```bash
    npx cdk destroy
    ```

2. Confirm the stack is gone with `aws cloudformation describe-stacks --stack-name FargateSnsSqsS3Stack`. Expected: a `does not exist` error.

3. The container images stay in the ECR repository that `cdk bootstrap` created. Delete them there if you no longer need them.

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
