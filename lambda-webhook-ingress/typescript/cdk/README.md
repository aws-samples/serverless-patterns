# Webhook ingress with Amazon API Gateway, AWS Lambda, and Amazon SQS in TypeScript

Written in TypeScript and deployed with the AWS Cloud Development Kit (AWS CDK), this pattern receives signed webhooks. An Amazon API Gateway HTTP API sends each request to an AWS Lambda function. The function checks the signature, stores the raw payload in Amazon DynamoDB, queues the delivery in Amazon Simple Queue Service (Amazon SQS), and answers `202`. A second function reads the queue and runs your code. Failed messages move to a dead-letter queue (DLQ). The sample checks Stripe-style and GitHub-style signatures.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/lambda-webhook-ingress-typescript-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage. Please see the [AWS Pricing page](https://aws.amazon.com/pricing/?trk=37863b44-0fe3-41d9-aa9e-b9f93682a646&sc_channel=el) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://aws.amazon.com/resources/create-account/?trk=37863b44-0fe3-41d9-aa9e-b9f93682a646&sc_channel=el) if you do not already have one, and log in. The identity you log in with needs permission to create the resources in this pattern.
* [AWS CLI v2](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html?trk=37863b44-0fe3-41d9-aa9e-b9f93682a646&sc_channel=el) (latest available version) installed and configured.
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git).
* [Node.js](https://nodejs.org/en/download/) and npm.
* The account and Region [bootstrapped](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html?trk=37863b44-0fe3-41d9-aa9e-b9f93682a646&sc_channel=el) for the AWS CDK. You do this once.

## Deployment Instructions

1. Clone the GitHub repository:

    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    ```

1. Change directory to the pattern directory:

    ```bash
    cd serverless-patterns/lambda-webhook-ingress/typescript/cdk
    ```

1. Install the dependencies:

    ```bash
    npm install
    ```

1. If you have never used the AWS CDK in this account and Region, bootstrap it:

    ```bash
    npx cdk bootstrap
    ```

1. Deploy the stack:

    ```bash
    npx cdk deploy
    ```

1. Note the outputs. `WebhookUrl` is the endpoint. Add `stripe` or `github` to the end. The stack creates one secret for each sender with a random value, so every request fails until you store the real one:

    ```bash
    aws secretsmanager put-secret-value --secret-id <StripeSecretArn> --secret-string '<your signing secret>'
    ```

    The function caches a secret for 5 minutes.

## When to use this pattern

[Webhook Events for the Amazon EventBridge Custom event bus](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-custom-bus-webhook-sources.html?trk=37863b44-0fe3-41d9-aa9e-b9f93682a646&sc_channel=el) gives you a managed URL and checks an HMAC signature, a static token, or basic authentication for you. To get events onto a bus, start there. Use this pattern when you also want:

* Deduplication by the sender's delivery ID. EventBridge deduplicates by content within 5 minutes.
* Raw payloads stored in DynamoDB, so you can replay a delivery.
* A queue and a DLQ for each sender, and a throttle for each sender.

## How it works

```
Sender --POST--> HTTP API (throttle for each route) --> Ingress function
                   verify signature, store the row, queue its key, answer 202
Queue for each sender (DLQ after MaxReceiveCount) --> Consumer function
                   load the row, run your handler, mark it processed
```

* **Verify.** `src/verify.ts` checks the signature over the exact bytes of the body. A Stripe-style header is `t=<seconds>,v1=<hex>` over `<seconds>.<body>`, and a timestamp more than 5 minutes old gets `401`. A GitHub-style header is `sha256=<hex>` over the body. See [Stripe signatures](https://docs.stripe.com/webhooks) and [GitHub deliveries](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries).
* **Deduplicate.** [Powertools for AWS Lambda (TypeScript) idempotency](https://docs.aws.amazon.com/powertools/typescript/latest/features/idempotency/?trk=37863b44-0fe3-41d9-aa9e-b9f93682a646&sc_channel=el) wraps the store and queue step, keyed by `<sender>#<delivery ID>` for 7 days. A repeat gets `202` and does nothing. The GitHub-style delivery header is not signed, so the signed digest is the delivery ID. A redelivery of the same body counts as a repeat. Use replay to run it again.
* **Process.** The consumer runs `handleDelivery` in `src/consumer.ts`. Replace it with your code. SQS can deliver a message twice, so make your code safe to run twice. A message that fails `MaxReceiveCount` times (a stack parameter, default 5) moves to the DLQ. The sample fails on a body that is not JSON.
* **Throttle.** Each sender has its own route limit and consumer concurrency. Change them in `src/providers.ts`. API Gateway throttling is best effort.
* **Replay.** `npm run replay -- <deliveryKey> [stackName]` queues a stored delivery again. To move DLQ messages back, run `aws sqs start-message-move-task --source-arn <StripeDlqArn>`.

Security:

* The routes require AWS IAM (SigV4) by default, so the deployed endpoint is not public. Real senders cannot sign with AWS credentials. To receive from them, deploy with `npx cdk deploy -c publicIntake=true`. Then the sender's signature is the only credential, and a request without a valid one gets `401` and writes nothing.
* Each function has only the actions it uses. The stack test checks the list.
* The `Deliveries` table holds raw payloads, which can hold personal data. For production, add a customer managed AWS KMS key, a time to live, an AWS WAF rate rule, and reserved concurrency.

## Testing

Run the tests. They need no AWS account:

```bash
npm test
```

To try the deployed stack, send a request signed with your AWS credentials and with the sender's signature. Replace `<StripeSecretArn>` and `<WebhookUrl>` with your stack outputs:

```bash
REGION=${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region)}}
eval "$(aws configure export-credentials --format env)"
SECRET=$(openssl rand -hex 24)
aws secretsmanager put-secret-value --secret-id <StripeSecretArn> --secret-string "$SECRET"
BODY='{"id":"evt_example_0001","object":"event","type":"example.created"}'
TIMESTAMP=$(date +%s)
SIGNATURE=$(printf '%s.%s' "$TIMESTAMP" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')
curl -i --aws-sigv4 "aws:amz:${REGION}:execute-api" --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" -H "x-amz-security-token: $AWS_SESSION_TOKEN" -X POST "<WebhookUrl>stripe" -H "stripe-signature: t=$TIMESTAMP,v1=$SIGNATURE" -H 'content-type: application/json' --data-binary "$BODY"
```

Wait 5 minutes after you store a secret. Expect `202`. In the DynamoDB console, the `Deliveries` table has the row `stripe#evt_example_0001` with status `PROCESSED` and `processedCount` 1. Run only the `curl` command again and expect `202` and no second row. Change one character of `BODY`, run only the `curl` command, and expect `401`. Run `npm run replay -- stripe#evt_example_0001` and `processedCount` becomes 2.

For a GitHub-style sender, sign the body alone, send `x-hub-signature-256: sha256=<hex>` to `<WebhookUrl>github`, and look for the key `github#<hex>`.

## Cleanup

1. Delete the stack:

    ```bash
    npx cdk destroy
    ```

1. Confirm the stack has been deleted:

    ```bash
    aws cloudformation list-stacks --query "StackSummaries[?contains(StackName,'LambdaWebhookIngress')].StackStatus"
    ```

AWS Secrets Manager keeps a deleted secret for a recovery period. See [Delete a secret](https://docs.aws.amazon.com/secretsmanager/latest/userguide/manage_delete-secret.html?trk=37863b44-0fe3-41d9-aa9e-b9f93682a646&sc_channel=el).

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
