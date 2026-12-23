# AWS Step Functions to AWS Entity Resolution to Amazon DynamoDB

This pattern deploys an automated entity matching pipeline that uses AWS Step Functions to orchestrate AWS Entity Resolution matching jobs. When customer records are uploaded to Amazon S3, Amazon EventBridge triggers the state machine, which starts a matching job, polls for completion, and writes the job history (status, record counts, start and end time) to Amazon DynamoDB.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/sfn-entity-resolution-dynamodb-cdk-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [Node.js 22+](https://nodejs.org/en/download/) installed (the AWS CDK CLI used by this pattern requires it)
* [AWS CDK v2](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html) installed and bootstrapped
* A Region where AWS Entity Resolution is available. See [AWS Entity Resolution endpoints and quotas](https://docs.aws.amazon.com/general/latest/gr/entity-resolution.html) for the list of Regions. The stack deploys to the Region of your AWS CLI configuration.

## How it works

1. Amazon S3 receives customer record files (JSON, one record per line) uploaded to the `records/` prefix.
2. Amazon EventBridge detects the new object and starts one execution of the AWS Step Functions state machine per uploaded object.
3. The state machine calls the AWS Entity Resolution `StartMatchingJob` API through an AWS SDK integration (no AWS Lambda function). If AWS Entity Resolution answers with `ExceedsLimitException`, `ConflictException` or `ThrottlingException`, the state machine waits and tries again.
4. The state machine waits 30 seconds, calls `GetMatchingJob` and repeats until the job status is `SUCCEEDED` or `FAILED`.
5. For a `SUCCEEDED` job, the state machine writes one item to the job history table in Amazon DynamoDB: job ID, status, `Metrics.MatchIDs`, `Metrics.InputRecords`, start time and end time.
6. For a `FAILED` job, the state machine writes the job ID, status and error message to the same table, then ends in a Fail state with the error message of the job as its cause.

AWS Entity Resolution reads the records through an AWS Glue table over the `records/` prefix and writes the matched output to a second Amazon S3 bucket.

## Important Notes

* AWS Entity Resolution runs one matching job at a time per Region, and this quota cannot be increased. While a job runs, `StartMatchingJob` returns `ExceedsLimitException`, so a second execution waits and retries every 60 seconds, increasing by a factor of 1.5, up to 10 retries (about 1 hour 53 minutes in total). The state machine times out after 2 hours.
* If a job is still running when the retries are used up, the waiting execution fails with `EntityResolution.ExceedsLimitException`.
* Each job processes all objects under `records/`, not only the new object. A retried execution may start a second job over the same data.
* `record_id` must be unique across all objects under `records/`. Records that share a `record_id` are left out of the matching and listed in the `error/` folder of the job output with the message `RecordId is a duplicate`.
* The DynamoDB table holds one item per job (job history), not match groups. The matched output is in the output bucket.

## Resources

- [AWS Entity Resolution documentation](https://docs.aws.amazon.com/entityresolution/latest/userguide/what-is-service.html)
- [AWS Step Functions SDK integrations](https://docs.aws.amazon.com/step-functions/latest/dg/supported-services-awssdk.html)
- [Using EventBridge with Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/EventBridge.html)

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    ```
2. Change directory to the pattern directory:
    ```bash
    cd serverless-patterns/sfn-entity-resolution-dynamodb-cdk/cdk
    ```
3. Install dependencies:
    ```bash
    npm install
    ```
4. Deploy the stack:
    ```bash
    npx cdk deploy
    ```

## Testing

Upload one file at a time. AWS Entity Resolution runs one matching job at a time per Region. Each upload processes all objects under records/.

1. Read the stack outputs. `REGION` comes from `AWS_REGION`, `AWS_DEFAULT_REGION` or your AWS CLI configuration, so use the Region you deployed to:
    ```bash
    REGION=${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region)}}
    out() { aws cloudformation describe-stacks --stack-name SfnEntityResolutionDynamodbStack --region "$REGION" \
      --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
    SOURCE_BUCKET=$(out SourceBucketName); OUTPUT_BUCKET=$(out OutputBucketName)
    TABLE=$(out MatchJobHistoryTableName); STATE_MACHINE_ARN=$(out StateMachineArn)
    ```

2. Upload a sample customer records file to the source bucket:
    ```bash
    cat > /tmp/customers.json << 'EOF'
    {"record_id": "1", "full_name": "John Smith", "email": "john.smith@email.com", "phone": "+1-555-0101", "address": "123 Main St, Seattle, WA 98101"}
    {"record_id": "2", "full_name": "J. Smith", "email": "jsmith@email.com", "phone": "555-0101", "address": "123 Main Street, Seattle WA"}
    {"record_id": "3", "full_name": "Jane Doe", "email": "jane.doe@company.com", "phone": "+1-555-0202", "address": "456 Oak Ave, Portland, OR 97201"}
    EOF
    aws s3 cp /tmp/customers.json "s3://$SOURCE_BUCKET/records/customers.json" --region "$REGION"
    ```

3. Check the AWS Step Functions execution in the AWS Console or with the AWS CLI. Run the command again until the status is `SUCCEEDED`:
    ```bash
    aws stepfunctions list-executions --state-machine-arn "$STATE_MACHINE_ARN" --region "$REGION" \
      --query 'executions[].[name,status]' --output text
    ```

4. Read the job history in Amazon DynamoDB:
    ```bash
    aws dynamodb scan --table-name "$TABLE" --region "$REGION"
    ```
   The item has the attributes `jobId`, `status`, `matchIds`, `inputRecords`, `startTime` and `endTime`.

5. Check the matched output in the output bucket:
    ```bash
    aws s3 ls "s3://$OUTPUT_BUCKET/matched-results/" --recursive --region "$REGION"
    ```

## Cleanup

1. Check that no execution is still running:
    ```bash
    aws stepfunctions list-executions --state-machine-arn "$STATE_MACHINE_ARN" --status-filter RUNNING \
      --region "$REGION" --query 'executions[].executionArn' --output text
    ```

2. Delete the stack. This deletes all data in the Amazon S3 buckets and in the Amazon DynamoDB table, so back up anything you need first:
    ```bash
    npx cdk destroy
    ```

3. Delete the local sample file:
    ```bash
    rm /tmp/customers.json
    ```

4. Confirm the stack is deleted:
    ```bash
    aws cloudformation describe-stacks --stack-name SfnEntityResolutionDynamodbStack --region "$REGION"
    ```
   The command returns a `does not exist` error.

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
