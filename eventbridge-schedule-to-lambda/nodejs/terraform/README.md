# Amazon EventBridge Scheduler to AWS Lambda

This pattern creates an Amazon EventBridge Scheduler schedule that invokes a Node.js AWS Lambda function every 5 minutes. The function logs each invocation to Amazon CloudWatch Logs. The pattern is deployed using Terraform.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/eventbridge-schedule-to-lambda-nodejs-terraform

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured, including a default Region
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [Terraform](https://developer.hashicorp.com/terraform/install) installed

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ```
    git clone https://github.com/aws-samples/serverless-patterns
    ```
1. Change directory to the pattern directory:
    ```
    cd serverless-patterns/eventbridge-schedule-to-lambda/nodejs/terraform
    ```
1. Initialize Terraform to download the providers:
    ```
    terraform init
    ```
1. Deploy the resources to the account and Region of your AWS CLI configuration. Enter `yes` when Terraform asks for confirmation:
    ```
    terraform apply
    ```

    Resource names include the prefix `scheduler-lambda`. To deploy a second copy to the same account, use a separate copy of this folder and set another prefix, for example `terraform apply -var="prefix=my-schedule"`. Pass the same value to `terraform destroy`.

1. Note the outputs. They contain the resource names that are used for testing.

## How it works

The schedule runs at `rate(5 minutes)` with the flexible time window off, and belongs to its own schedule group. The schedule has no start date, so the first invocation happens right after the deployment.

On each run, EventBridge Scheduler assumes an IAM role and invokes the Lambda function. The role can invoke only this function, and its trust policy accepts only schedules in this schedule group. The function writes the `time` field of the event to a log group that Terraform creates and deletes with the other resources.

## Testing

1. Follow the function logs:
    ```bash
    aws logs tail "$(terraform output -raw log_group_name)" --since 10m --follow
    ```
1. Wait up to 5 minutes for the next invocation. Each one logs a line like this:
    ```
    INFO Amazon EventBridge Scheduler triggered at: 2026-01-01T12:00:00Z
    ```
1. Press `Ctrl+C` to stop.
1. Optional: test the function without waiting for the schedule. Invoke it with a sample event:
    ```bash
    aws lambda invoke --function-name "$(terraform output -raw function_name)" --cli-binary-format raw-in-base64-out --payload '{"time": "2026-01-01T12:00:00Z"}' output.txt
    ```

    The same event as JSON, for a test in the Lambda console:
    ```json
    {
      "time": "2026-01-01T12:00:00Z"
    }
    ```

## Cleanup

1. Delete the resources. Enter `yes` when Terraform asks for confirmation:
    ```bash
    terraform destroy
    ```
1. Confirm that no resources remain. The command returns no output:
    ```bash
    terraform state list
    ```
----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
