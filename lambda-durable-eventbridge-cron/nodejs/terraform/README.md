# Amazon EventBridge Scheduler to an AWS Lambda durable function

Run a batch every five minutes with Terraform and Node.js. The workflow calculates a total, pauses for ten seconds, and logs the saved summary when it resumes.

## Requirements

* An AWS account and AWS CLI configured for a [Region that supports Lambda durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html). Use an AWS CLI release that includes `aws lambda list-durable-executions-by-function`.
* Permissions to manage Lambda functions, log groups, IAM roles and policies, and EventBridge Scheduler schedules and groups. Testing also requires access to Lambda durable execution history.
* Terraform 1.7 or later, Git, OpenSSL, and jq. The optional local replay test uses Node.js 22 or later and npm because the SDK test runner requires it.

The schedule runs every five minutes until you remove it. [AWS charges may apply](https://aws.amazon.com/pricing/).

## Deployment Instructions

1. Clone the repository and open the variant.

   ```bash
   git clone https://github.com/aws-samples/serverless-patterns.git
   cd serverless-patterns/lambda-durable-eventbridge-cron/nodejs/terraform
   ```

2. Choose a unique name and review the plan before deploying.

   ```bash
   export TF_VAR_name="durable-cron-$(openssl rand -hex 4)"
   terraform init
   terraform plan
   terraform apply
   ```

   Keep the same name, credentials, and AWS Region through cleanup. Terraform packages the two source files in `src/`. The sample uses the [durable execution SDK included in the Lambda runtime](https://docs.aws.amazon.com/lambda/latest/dg/durable-supported-runtimes.html).

## How it works

At five-minute intervals in UTC, EventBridge Scheduler sends the scheduled time and three sample amounts to a published version of the workflow. The schedule's role can invoke only that version. Its trust policy is scoped to the dedicated schedule group and the deploying account.

1. The `process` operation invokes a Lambda function that counts the amounts and calculates their sum.
2. The `pause` operation waits ten seconds. Lambda saves the completed work and suspends the workflow.
3. On replay, the SDK uses the saved processor result. The `notify` operation invokes a second function that logs the summary and returns it.

The notification uses a log entry to simulate delivery. The example keeps execution history for one day and log groups for seven days.

## Testing

### Local checks

Run the Terraform mock test and the AWS durable execution SDK's local runner without AWS credentials. The runner skips the ten-second delay and checks that each activity runs once across replay.

```bash
terraform init
terraform test
npm install --ignore-scripts --no-package-lock
npm test
```

### Verify the scheduled execution

1. Wait for the next five-minute boundary and allow time for the workflow to finish. Run the following commands in the same shell. If the lookup returns `None`, repeat it after a minute. For a failed execution, inspect its history in the Lambda console.

   ```bash
   workflow=$(terraform output -raw workflow_arn)
   execution=$(aws lambda list-durable-executions-by-function \
     --function-name "${workflow%:*}" --qualifier "${workflow##*:}" \
     --statuses SUCCEEDED --max-items 1 --query 'DurableExecutions[0].DurableExecutionArn' --output text)
   printf '%s\n' "$execution"
   ```

2. Inspect the checkpoint history. Look for `process`, `pause`, and `notify` in order, with a completed wait between the two invokes.

   ```bash
   aws lambda get-durable-execution-history --durable-execution-arn "$execution" \
     --query 'Events[].[EventType,Name]' --output table
   ```

3. Check that the result includes the scheduled time and the sum of 12, 8 and 5. The comparison should print `true`.

   ```bash
   aws lambda get-durable-execution --durable-execution-arn "$execution" \
     --query Result --output text |
     jq -e '.count == 3 and .total == 25 and (.scheduledAt | endswith("Z"))'
   ```

## Cleanup

Destroy the example after the execution finishes to stop further invocations. Check that Terraform lists no resources.

```bash
terraform destroy
terraform state list
```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
