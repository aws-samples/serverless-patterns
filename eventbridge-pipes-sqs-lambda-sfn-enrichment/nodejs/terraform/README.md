# Amazon SQS to AWS Lambda with AWS Step Functions enrichment

An Amazon EventBridge pipe reads Amazon SQS messages, looks up orders in Amazon DynamoDB through an AWS Step Functions Express workflow, and sends matches to AWS Lambda.

## Requirements

* AWS CLI credentials and a Region, plus permissions to deploy the example.
* Terraform 1.7 or later, Git, and OpenSSL.

## Deployment Instructions

1. Clone the repository and open the variant.

   ```bash
   git clone https://github.com/aws-samples/serverless-patterns.git
   cd serverless-patterns/eventbridge-pipes-sqs-lambda-sfn-enrichment/nodejs/terraform
   ```

2. Choose a unique name and deploy.

   ```bash
   export TF_VAR_name="pipes-sqs-enrichment-$(openssl rand -hex 4)"
   terraform init
   terraform plan
   terraform apply
   ```

   Use the same AWS credentials and Region for Terraform and the AWS CLI commands below.

## How it works

The pipe reads one SQS message per batch. The Express workflow parses the message body, looks up its `order_id`, and returns a one-element array for a matching order. A missing order returns an empty array, which skips the Lambda target. The Node.js handler logs the enriched order ID and status. Amazon SQS can redrive messages that repeatedly fail processing to the dead-letter queue.

## Testing

The Terraform test uses a mock AWS provider and does not create AWS resources.

```bash
terraform init
terraform test
```

For a live test, use a fresh deployment and follow these steps.

1. Wait for the pipe to report `RUNNING`. Repeat the state check until it is running, then seed the order table.

   ```bash
   aws pipes describe-pipe --name "$(terraform output -raw pipe_name)" \
     --query CurrentState --output text
   table=$(terraform output -raw table_name)
   aws dynamodb put-item --table-name "$table" \
     --item '{"Id":{"S":"demo-order"},"Status":{"S":"PAID"}}'
   ```

2. Send the order ID over SQS and check the Lambda logs for `"orderId":"demo-order"` and `"orderStatus":"PAID"`. Repeat the log read if delivery takes a few seconds.

   ```bash
   aws sqs send-message --queue-url "$(terraform output -raw queue_url)" \
     --message-body '{"order_id":"demo-order"}'
   aws logs tail "$(terraform output -raw log_group_name)" --since 5m
   ```

3. Verify that looking up an absent order succeeds and returns `[]`.

   ```bash
   aws stepfunctions start-sync-execution --state-machine-arn "$(terraform output -raw state_machine_arn)" \
     --input '[{"body":"{\"order_id\":\"missing-order\"}"}]' --query '[status,output]' --output json
   ```

   Expect `["SUCCEEDED", "[]"]`.

4. Confirm that the source queue has drained after processing the known order. Repeat this check until all three approximate counts are zero.

   ```bash
   queue=$(terraform output -raw queue_url)
   aws sqs get-queue-attributes --queue-url "$queue" \
     --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible ApproximateNumberOfMessagesDelayed \
     --query Attributes --output json
   ```

5. Send the missing order ID through the pipe. Wait for the approximate queue counts to settle, then repeat the queue attribute check above. Expect all three counts to return to zero.

   ```bash
   group=$(terraform output -raw log_group_name)
   start_time=$(($(date +%s) * 1000))
   aws sqs send-message --queue-url "$queue" --message-body '{"order_id":"missing-order"}'
   sleep 65
   ```

   Check the Lambda logs from the time you sent the missing order. Expect no new invocation.

   ```bash
   aws logs filter-log-events --log-group-name "$group" --start-time "$start_time" \
     --query 'events[].message' --output json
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
