# Filter Amazon DynamoDB Streams with Amazon EventBridge Pipes

Two Amazon EventBridge pipes read one Amazon DynamoDB stream. One accepts `INSERT` and emits `OrderCreated`. The other accepts `MODIFY` and emits `OrderUpdated`.

## Requirements

* AWS CLI credentials and a Region, plus permissions to deploy the example.
* Terraform 1.7 or later, Git, jq, and OpenSSL.

## Deployment Instructions

1. Clone the repository and open the variant.

   ```bash
   git clone https://github.com/aws-samples/serverless-patterns.git
   cd serverless-patterns/eventbridge-pipes-ddbstream-filters/terraform
   ```

2. Choose a unique name and deploy.

   ```bash
   export TF_VAR_name="pipes-ddb-filters-$(openssl rand -hex 4)"
   terraform init
   terraform plan
   terraform apply
   ```

   Use the same AWS credentials and Region for Terraform and the AWS CLI commands below.

## How it works

Both pipes start at the beginning of the available stream and read one record per batch. They filter by `eventName` and send matching records to a custom event bus. The bus rule forwards events from `myapp.orders` to an observation queue for the walkthrough. The pipes use a separate dead-letter queue for failed deliveries.

## Testing

The Terraform test uses a mock AWS provider and does not create AWS resources.

```bash
terraform init
terraform test
```

For a live test, use a fresh deployment and follow these steps.

1. Wait until both pipes report `RUNNING`.

   ```bash
   terraform output -json pipe_names | jq -r '.[]' | while read -r pipe; do
     aws pipes describe-pipe --name "$pipe" --query CurrentState --output text
   done
   ```

2. Insert, update, and delete an order. Insert a second order to verify that processing continues after the delete.

   ```bash
   table=$(terraform output -raw table_name)
   key='{"id":{"S":"example-order"}}'
   aws dynamodb put-item --table-name "$table" \
     --item '{"id":{"S":"example-order"},"orderStatus":{"S":"NEW"}}'
   aws dynamodb update-item --table-name "$table" --key "$key" \
     --update-expression 'SET orderStatus = :status' \
     --expression-attribute-values '{":status":{"S":"PAID"}}' >/dev/null
   aws dynamodb delete-item --table-name "$table" --key "$key"
   aws dynamodb put-item --table-name "$table" \
     --item '{"id":{"S":"example-order-after-delete"},"orderStatus":{"S":"NEW"}}'
   ```

3. Poll the queue until both `OrderCreated INSERT` events and the `OrderUpdated MODIFY` event arrive. The first order should produce a created and an updated event, and `example-order-after-delete` should produce a created event. The events may arrive in any order or be delivered more than once. Continue polling to check that no `REMOVE` event is delivered.

   ```bash
   queue=$(terraform output -raw observation_queue_url)
   aws sqs receive-message --queue-url "$queue" --wait-time-seconds 10 \
     --max-number-of-messages 10 --output json |
     jq -r '.Messages[]?.Body | fromjson | [."detail-type", .detail.eventName, .detail.dynamodb.Keys.id.S] | @tsv'
   ```

## Cleanup

Destroy the resources with the same name and AWS Region, then verify that the Terraform state is empty.

```bash
terraform destroy
terraform state list
```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
