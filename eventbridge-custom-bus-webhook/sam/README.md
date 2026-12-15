# Amazon EventBridge Custom Event Bus webhooks to Amazon SQS

This pattern deploys an Amazon EventBridge Custom Event Bus with a webhook event source. A sender, such as a shipping carrier, posts HMAC-signed JSON to an HTTPS URL that EventBridge hosts, so you run no server. EventBridge verifies each request, drops exact repeats, and publishes the accepted body to the bus. A Subscriber filters the events on their payload and delivers them to an Amazon SQS queue, with a second queue as the dead-letter queue.

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) version 2.41.2 or later, installed and configured. Webhook event sources are not in earlier versions. This pattern was tested with 2.44.0.
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [AWS Serverless Application Model](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-install.html) (AWS SAM) installed. This pattern was tested with SAM CLI 1.162.1.
* `curl` and `openssl`, to send a signed request in the testing steps.
* A Region where the Custom Event Bus is available. This pattern was tested in `us-east-1`.

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ```
    git clone https://github.com/aws-samples/serverless-patterns
    ```
1. Change directory to the pattern directory:
    ```
    cd serverless-patterns/eventbridge-custom-bus-webhook/sam
    ```
1. From the command line, use AWS SAM to deploy the AWS resources for the pattern as specified in the template.yaml file:
    ```
    sam deploy --guided
    ```
1. During the prompts:
    * Enter a stack name. The names of the bus, the event source and the Subscriber are built from it, so keep it short.
    * Enter the desired AWS Region.
    * Allow SAM CLI to create IAM roles with the required permissions.

    Once you have run `sam deploy --guided` mode once and saved arguments to a configuration file (samconfig.toml), you can use `sam deploy` in future to use these defaults.

1. Note the outputs from the SAM deployment process. These contain the resource names and ARNs which are used for testing.

## How it works

![Architecture: a carrier signs each request and posts it to the webhook event source, EventBridge verifies the signature with a secret in AWS Secrets Manager, publishes the event to the Custom Event Bus, and a Subscriber delivers it to the target queue or, after retries, the dead-letter queue](architecture.png)

1. **Send.** The sender signs the JSON body with the shared secret and posts it to the webhook URL.
1. **Verify.** EventBridge reads the secret that it created in AWS Secrets Manager, checks the HMAC signature, and drops a request that repeats an earlier one within 5 minutes. The sender gets HTTP 200 either way.
1. **Publish.** EventBridge publishes the accepted body to the bus as an event. The `X-Carrier-Request-Id` header is copied into the event's metadata.
1. **Deliver.** The Subscriber matches events that have a `trackingId` and delivers each one, with its metadata, to the target queue.
1. **Handle failures.** If the first attempt and both retries fail, the Subscriber writes a failure record to the dead-letter queue. The record names the event and the error and does not hold the event itself.

### Good to know

* The webhook URL is sensitive: anyone who has it and a valid signature can send events to your bus. The template does not output it. You read it with `describe-event-source`, and AWS CloudTrail records it as `HIDDEN_DUE_TO_SECURITY_REASONS`.
* EventBridge generates the signing secret. You read it from Secrets Manager and give it to the sender. `rotate-webhook-credentials` replaces it. In testing, the previous secret was still accepted 895 seconds after rotation and rejected after 942 seconds, so update the sender within 15 minutes.
* The duplicate check hashes the body and the copied headers. A repeat with a different `X-Carrier-Request-Id` is a new event, so list only headers that keep their value when the sender retries.
* A webhook event has no `aws:Source` or `aws:DetailType`, so the Subscriber filters on `DATA`. Each event's group ID is a hash of its content, so webhook events have no order relative to each other.
* The queues use SSE-SQS encryption. The trust policies of both roles accept only EventBridge resources in your account.
* For production, consider an AWS KMS key for the bus, the queues and the secret, Subscriber logs and alarms with an alarm action, and retry values that match the outage that the target must survive. The template comments show where each change goes.

## Testing

1. Store the stack outputs and the webhook details in variables. Replace `STACK_NAME` with the name you chose:
    ```bash
    STACK_NAME=STACK_NAME
    get_output() { aws cloudformation describe-stacks --stack-name "$STACK_NAME" \
      --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
    EVENT_SOURCE_ARN=$(get_output WebhookEventSourceArn)
    TARGET_QUEUE_URL=$(get_output TargetQueueUrl)
    DLQ_URL=$(get_output DeadLetterQueueUrl)
    read -r WEBHOOK_URL SECRET_ARN <<< "$(aws eventsv2 describe-event-source --event-source-arn "$EVENT_SOURCE_ARN" \
      --query 'EventSourceDetails.WebhookDetails.[WebhookUrl,SecretArn]' --output text)"
    SECRET=$(aws secretsmanager get-secret-value --secret-id "$SECRET_ARN" --query SecretString --output text)
    ```
1. Sign a request body and send it, as the sender would. The call returns HTTP 200:
    ```bash
    BODY='{"carrier":"carrier-a","trackingId":"TRK-9001","orderId":"1001","status":"SHIPPED"}'
    SIGNATURE=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
    curl -s -o /dev/null -w "HTTP %{http_code}\n" -X POST "$WEBHOOK_URL" \
      -H "Content-Type: application/json" -H "X-Signature: $SIGNATURE" -H "X-Carrier-Request-Id: req-1" -d "$BODY"
    ```
1. Read the event from the target queue. The request body is under `Data`, and the listed header is under `Metadata` in lowercase:
    ```bash
    aws sqs receive-message --queue-url "$TARGET_QUEUE_URL" --max-number-of-messages 10 \
      --wait-time-seconds 10 --query 'Messages[].Body' --output text
    ```
    The output is similar to the following, abridged:
    ```json
    {"Data":{"carrier":"carrier-a","trackingId":"TRK-9001","orderId":"1001","status":"SHIPPED"},
     "Metadata":{"x-carrier-request-id":"req-1"},
     "SystemMetadata":{"ContentType":"application/json","aws:EventId":"a1b2c3d4-5678-90ab-cdef-EXAMPLE11111","aws:DeliveryType":"LIVE"}}
    ```
1. Send the same request again. The call returns HTTP 200, and no second message arrives:
    ```bash
    curl -s -o /dev/null -w "HTTP %{http_code}\n" -X POST "$WEBHOOK_URL" \
      -H "Content-Type: application/json" -H "X-Signature: $SIGNATURE" -H "X-Carrier-Request-Id: req-1" -d "$BODY"
    aws sqs receive-message --queue-url "$TARGET_QUEUE_URL" --wait-time-seconds 10 \
      --query 'length(Messages || `[]`)' --output text
    ```
    The second command prints `0`.
1. Send the same body with a different `X-Carrier-Request-Id`. The header is part of the duplicate check, so the event is published:
    ```bash
    curl -s -o /dev/null -w "HTTP %{http_code}\n" -X POST "$WEBHOOK_URL" \
      -H "Content-Type: application/json" -H "X-Signature: $SIGNATURE" -H "X-Carrier-Request-Id: req-2" -d "$BODY"
    aws sqs receive-message --queue-url "$TARGET_QUEUE_URL" --wait-time-seconds 10 \
      --query 'length(Messages || `[]`)' --output text
    ```
    The second command prints `1`.
1. Send requests that EventBridge rejects:
    ```bash
    curl -s -o /dev/null -w "wrong signature: HTTP %{http_code}\n" -X POST "$WEBHOOK_URL" \
      -H "Content-Type: application/json" -H "X-Signature: 0000" -d "$BODY"
    curl -s -o /dev/null -w "no signature: HTTP %{http_code}\n" -X POST "$WEBHOOK_URL" \
      -H "Content-Type: application/json" -d "$BODY"
    NOT_JSON='not json'
    BAD_SIGNATURE=$(printf '%s' "$NOT_JSON" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
    curl -s -o /dev/null -w "body not JSON: HTTP %{http_code}\n" -X POST "$WEBHOOK_URL" \
      -H "Content-Type: application/json" -H "X-Signature: $BAD_SIGNATURE" -d "$NOT_JSON"
    ```
    The first two return HTTP 403 and the third returns HTTP 400. None of them publishes an event, so the dead-letter queue stays empty.

## Cleanup

1. Delete the stack:
    ```bash
    sam delete --stack-name "$STACK_NAME"
    ```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
