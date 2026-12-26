# AWS Step Functions to Amazon SQS

This Terraform example sends part of a Standard workflow's input to an Amazon SQS queue. You can verify that the execution succeeds before you read the message.

## Requirements

* Terraform 1.7 or later, Git, OpenSSL, and jq.
* AWS CLI with credentials, a Region, and permissions to deploy and test the example.

## Deployment Instructions

1. Clone the repository and open the Terraform variant.

   ```bash
   git clone https://github.com/aws-samples/serverless-patterns.git
   cd serverless-patterns/sfn-sqs/terraform
   ```

2. Choose a unique name and review the plan before applying it. AWS usage may incur charges.

   ```bash
   export TF_VAR_name="sfn-sqs-$(openssl rand -hex 4)"
   terraform init
   terraform plan
   terraform apply
   ```

   Keep the same name, credentials, and AWS Region through cleanup.

## How it works

The workflow calls the [Amazon SQS service integration](https://docs.aws.amazon.com/step-functions/latest/dg/connect-sqs.html) directly. The task selects `$.message` as the message body. Its execution role can send messages only to the queue created by this example. The workflow finishes when Amazon SQS acknowledges the send, so a consumer can process the message later.

## Testing

To check the workflow definition and IAM permissions locally, run the mock test. It uses a simulated AWS provider and creates no AWS resources.

```bash
terraform init
terraform test
```

For a live test, run these commands in the same shell after deployment.

1. Start a new execution with a message and a separate tracking field.

   ```bash
   execution=$(aws stepfunctions start-execution \
     --state-machine-arn "$(terraform output -raw state_machine_arn)" \
     --input '{"message":{"hello":"world"},"tracking":"execution-only"}' \
     --query executionArn --output text)
   ```

2. Check the execution status. Repeat while it is `RUNNING`. Wait for `SUCCEEDED` before receiving the message.

   ```bash
   aws stepfunctions describe-execution --execution-arn "$execution" \
     --query status --output text
   ```

   If the execution fails, inspect its history in Step Functions. If Amazon SQS explicitly denied `sqs:SendMessage`, check that the execution role grants that action on the deployed queue. [IAM changes can take time to propagate](https://docs.aws.amazon.com/IAM/latest/UserGuide/troubleshoot.html#troubleshoot_general_eventual-consistency). If the policy is correct and was just created, wait briefly and repeat step 1 once.

3. Read the message. The comparison should print `true` because the body contains only `{"hello":"world"}`. If the poll returns no message, repeat the receive command.

   ```bash
   queue=$(terraform output -raw queue_url)
   aws sqs receive-message --queue-url "$queue" --wait-time-seconds 20 \
     --max-number-of-messages 1 --query 'Messages[0].Body' --output text |
     jq -e '. == {"hello":"world"}'
   ```

## Cleanup

Destroy the example and verify that Terraform lists no resources.

```bash
terraform destroy
terraform state list
```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
