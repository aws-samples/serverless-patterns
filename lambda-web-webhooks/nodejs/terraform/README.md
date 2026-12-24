# Webhook ingestion on AWS Lambda Web Functions with Amazon DynamoDB

This pattern accepts signed Stripe, GitHub, and generic webhooks and stores each event once in Amazon DynamoDB.

## Requirements

* AWS CLI credentials with permission to deploy the pattern in a Region that supports [Lambda Web Functions](https://docs.aws.amazon.com/lambda/latest/dg/web-functions.html).
* Terraform 1.10 or later, Git, OpenSSL, and Node.js with npm.
* An [AWS Secrets Manager secret](https://docs.aws.amazon.com/secretsmanager/latest/userguide/create_secret.html) in the deployment account and Region, encrypted with the default Secrets Manager key. Store a JSON object with the keys `stripe`, `github`, and `generic`, each holding a different signing key of at least 16 characters. Use disposable keys when testing.

## Deployment Instructions

1. Clone the repository, open the variant, and install its locked production dependencies.

   ```bash
   git clone https://github.com/aws-samples/serverless-patterns.git
   cd serverless-patterns/lambda-web-webhooks/nodejs/terraform
   npm ci --prefix src --omit=dev
   ```

2. Set `AWS_REGION` to a supported Region and `TF_VAR_signing_secret_arn` to the full ARN of your secret. Use a unique resource name and keep these settings for cleanup.

   ```bash
   export TF_VAR_aws_region="${AWS_REGION:?Set AWS_REGION}"
   export TF_VAR_name="webhooks-$(openssl rand -hex 4)"
   export TF_VAR_signing_secret_arn="${TF_VAR_signing_secret_arn:?Set TF_VAR_signing_secret_arn}"
   terraform init
   terraform plan
   terraform apply
   ```

## How it works

The public Web Function validates the provider's signature against the original request bytes before parsing JSON. It reads the three signing keys from Secrets Manager when each execution environment starts. Terraform passes the secret ARN to the function. After changing a signing key, replace the revision so new environments load it.

Terraform uploads the archived app to a versioned Amazon S3 bucket and pins that version to the Web Function revision. The bucket policy requires HTTPS for non-service principals.

The event ID is the Stripe or generic payload's `id`, or GitHub's `X-GitHub-Delivery` header. Each successful request conditionally writes the provider and ID to DynamoDB. A duplicate returns HTTP 200 with `duplicate: true` and leaves the original record intact. Items expire after 30 days. Use your AWS identity to inspect stored events in DynamoDB.

## Testing

After installing the app dependencies, run the local Terraform tests from this folder. They use a mock AWS provider and require no AWS credentials or deployed resources.

```bash
terraform init
terraform test
```

In Bash, run the following against a disposable deployment. Enter its generic signing key when prompted. The script sends a signed event twice and then verifies rejection of an invalid signature.

```bash
(
  set -eu
  TEST_ENDPOINT=$(terraform output -raw endpoint_url)
  read -r -s -p 'Generic test signing key: ' TEST_SIGNING_KEY
  printf '\n'
  export TEST_ENDPOINT TEST_SIGNING_KEY

  node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';

const id = randomUUID();
const body = JSON.stringify({ id, type: 'example.received' });
const signature = createHmac('sha256', process.env.TEST_SIGNING_KEY).update(body).digest('hex');
const send = (value) => fetch(process.env.TEST_ENDPOINT + '/webhooks/generic', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'x-webhook-signature': value },
  body,
});

const first = await send(signature);
assert.equal(first.status, 200);
const event = await first.json();
assert.equal(event.eventId, 'generic:' + id);
assert.equal(event.duplicate, undefined);

const replay = await send(signature);
assert.equal(replay.status, 200);
assert.equal((await replay.json()).duplicate, true);

assert.equal((await send('0'.repeat(64))).status, 401);
console.log('Accepted, deduplicated, and rejected invalid signature. Event ID: ' + event.eventId);
JS
)
```

Inspect the event in the table named by `terraform output -raw table_name` using the AWS console or CLI.

## Cleanup

Run the following with the original settings.

```bash
terraform destroy
terraform state list
```

The state list should be empty. Delete the Secrets Manager secret separately if you created it for this test.

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
