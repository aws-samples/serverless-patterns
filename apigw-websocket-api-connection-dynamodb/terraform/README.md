# Track Amazon API Gateway WebSocket connections in Amazon DynamoDB

This Terraform pattern connects an Amazon API Gateway WebSocket API directly to Amazon DynamoDB to track active connections.

## Requirements

* An AWS account with access to create and delete the example's resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), with credentials and a Region configured.
* [Terraform](https://developer.hashicorp.com/terraform/install) 1.7 or later, Git, OpenSSL, and [wscat](https://docs.aws.amazon.com/apigateway/latest/developerguide/apigateway-how-to-call-websocket-api-wscat.html).

## Deployment Instructions

1. Clone this repository and open the pattern folder.

   ```bash
   git clone https://github.com/aws-samples/serverless-patterns.git
   cd serverless-patterns/apigw-websocket-api-connection-dynamodb/terraform
   ```

2. Choose a unique resource prefix and deploy.

   ```bash
   export TF_VAR_name_prefix="websocket-dynamodb-$(openssl rand -hex 4)"
   terraform init
   terraform plan
   terraform apply
   ```

## How it works

API Gateway uses `PutItem` on `$connect` and `DeleteItem` on `$disconnect`. A request mapping template takes the connection ID from the API Gateway request context. The table stores the ID and a numeric Time to Live (TTL) timestamp 24 hours after connection. API Gateway delivers disconnect events on a best-effort basis, so DynamoDB can eventually remove a stale item after its TTL expires.

The example exposes an unauthenticated WebSocket handshake for the lifecycle test. Both routes use an integration role limited to the two write operations on the example table.

## Testing

Run the local Terraform tests from this folder. They use a mock AWS provider and require no AWS credentials or deployed resources.

```bash
terraform init
terraform test
```

After deployment, use the same AWS Region and credentials to test the WebSocket connection.

1. Connect in one terminal and keep the connection open.

   ```bash
   wscat -c "$(terraform output -raw websocket_url)"
   ```

   If the first connection fails immediately after deployment, wait briefly and retry.

2. In a second terminal, run a strongly consistent scan of the sample table while the only test client is connected. Note its `connectionid.S` value and `ttl.N` value. The expiry should be about one day ahead of `date +%s`.

   ```bash
   table_name=$(terraform output -raw table_name)
   aws dynamodb scan --table-name "$table_name" --consistent-read
   ```

3. Close wscat with Ctrl+C. Run the same scan again and verify that the connection ID is gone. Allow a few seconds for the disconnect event to arrive.

## Cleanup

Use the same prefix, Region, and credentials as the deployment.

```bash
terraform destroy
terraform state list
```

The state list should be empty.

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
