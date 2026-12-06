# Filter and transform Amazon SQS messages with Amazon EventBridge Pipes (Terraform)

Connect an Amazon SQS queue to Amazon CloudWatch Logs through an EventBridge pipe. The pipe filters order messages by status and writes a readable message for each match. This Terraform variant follows the [SAM example](../sam/) by Anup Rajpara.

## Requirements

- Terraform 1.10 or later, Git, AWS CLI v2, jq, and OpenSSL.
- AWS credentials with permission to deploy the resources, send messages to the queue, and read the target logs.

The queue, pipe, and log group can incur AWS charges.

## Deployment Instructions

1. Clone the repository and open the pattern folder.

   ```bash
   git clone https://github.com/aws-samples/serverless-patterns.git
   cd serverless-patterns/eventbridge-pipes-sqs-to-cwlog/terraform
   ```

2. Set `AWS_REGION` to the Region you want to use. Initialize Terraform, review the plan, and apply it.

   ```bash
   export TF_VAR_aws_region="$AWS_REGION"
   export TF_VAR_name="orders-pipe-$(openssl rand -hex 4)"
   terraform init
   terraform plan
   terraform apply
   ```

## How it works

EventBridge Pipes polls the SQS queue one message at a time. It matches JSON bodies whose `status` is `REJECTED` or `RETURNED`. The input template turns each matching body into a log message containing its `id` and `status`. The pipe removes nonmatching messages from the queue. Use a dedicated source queue for this filter.

The execution role trusts this pipe and grants it permission to read and delete messages in the source queue and write to streams in the target log group.

## Testing

1. Read the Terraform outputs and check that the pipe’s current state is `RUNNING`. Repeat the check if it is still starting.

   ```bash
   queue_url=$(terraform output -raw queue_url)
   log_group=$(terraform output -raw log_group_name)
   pipe_name=$(terraform output -raw pipe_name)
   aws pipes describe-pipe --name "$pipe_name" --region "$TF_VAR_aws_region" --query CurrentState
   ```

2. Send four messages. The unique test ID lets you find these messages if you repeat the test.

   ```bash
   run_id=$(openssl rand -hex 4)
   for status in REJECTED RETURNED COMPLETED DELIVERED; do
     message=$(jq -nc --arg id "$run_id-$status" --arg status "$status" '{id:$id,status:$status}')
     aws sqs send-message --queue-url "$queue_url" --region "$TF_VAR_aws_region" \
       --message-body "$message" --query MessageId --output text
   done
   ```

3. Check the logs for the test ID. Repeat the command until you see `Order ID <run-id>-REJECTED requires immediate attention. Order status REJECTED` and the equivalent line for `RETURNED`. The `COMPLETED` and `DELIVERED` IDs should be absent.

   ```bash
   aws logs tail "$log_group" --since 10m --region "$TF_VAR_aws_region" | grep -F "$run_id-"
   ```

4. Check that visible and in-flight message counts settle at zero. These SQS counts are approximate and can take time to update.

   ```bash
   aws sqs get-queue-attributes --queue-url "$queue_url" --region "$TF_VAR_aws_region" \
     --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible \
     --query Attributes
   ```

## Cleanup

Use the same credentials, Region, and name to destroy the example. Terraform deletes the pipe, the queue and its messages, the log group and its data, and the execution role.

```bash
terraform destroy
terraform state list
```

The state list should be empty.

----

SPDX-License-Identifier: MIT-0
