# Amazon Macie to AWS Step Functions to Amazon S3 Quarantine

This pattern deploys an Amazon Macie sensitive data discovery job for an Amazon S3 bucket. Each sensitive data finding goes through Amazon EventBridge to an AWS Step Functions state machine that classifies it by severity. An AWS Lambda function quarantines objects with a high-severity finding into a second Amazon S3 bucket, and Amazon SNS notifies a security team about every finding.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/macie-sfn-s3-quarantine-cdk-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [Node.js 22 or later](https://nodejs.org/en/download/) installed (the AWS CDK CLI requires it)
* [AWS CDK v2](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html) installed and bootstrapped
* Amazon Macie is enabled per account and Region. Deployment step 2 checks whether it is already enabled in your Region.

## How it works

1. The stack enables Amazon Macie (unless you use an existing session), puts one synthetic sample object in the monitored bucket, and creates a daily sensitive data discovery job for that bucket. Enabling Macie does not analyze any object, a discovery job does. The job analyzes the objects that already exist right after it is created, and later runs analyze objects that are new or changed.
2. When Macie finds sensitive data in an object, it creates a sensitive data finding and publishes it to Amazon EventBridge immediately. The Macie publishing frequency setting applies to updates to policy findings only.
3. An Amazon EventBridge rule matches `SensitiveData` finding types and starts the AWS Step Functions state machine.
4. The state machine routes by the finding's severity score (1 is Low, 2 is Medium, 3 is High):
   - High (3): the Lambda function copies the object to the quarantine bucket, then deletes every version and delete marker of that key from the monitored bucket
   - Medium (2): the Lambda function tags the object with the finding details
   - Low (1): notification only
5. Amazon SNS sends an email with the finding details for every finding.

## Important Notes

* Quarantine permanently deletes all versions of the object from the monitored bucket. The quarantine bucket keeps only the version that Macie analyzed.
* The discovery job runs daily. An object that you upload later is analyzed on the next run, or sooner if you start a one-time job as shown in Testing.
* The Lambda function copies the object with a single copy call, so quarantine works for objects up to 5 GB.
* A discovery job cannot be edited, and a cancelled job cannot be restarted. Destroying the stack cancels the job.
* Macie is account-wide in a Region and a Region has one session. If Macie is already enabled, deploy with `-c useExistingMacieSession=true` and the stack leaves your session alone. Disabling Macie in a Region deletes its findings and jobs there.

## Deployment Instructions

1. Clone the repository and change directory to the pattern directory:
    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    cd serverless-patterns/macie-sfn-s3-quarantine-cdk/cdk
    ```
2. Set the Region you deploy to, then check whether Amazon Macie is already enabled there. If the second command returns a session, add `-c useExistingMacieSession=true` to the deploy command in step 4, so the stack leaves your session alone:
    ```bash
    export REGION=us-west-2
    aws macie2 get-macie-session --region "${REGION}"
    ```
3. Install dependencies and build:
    ```bash
    npm install
    npm run build
    ```
4. Deploy the stack:
    ```bash
    AWS_REGION="${REGION}" npx cdk deploy --parameters NotificationEmail=your-email@example.com
    ```
5. Confirm the Amazon SNS subscription email you receive.

## Testing

1. Read the stack outputs into variables:
    ```bash
    STACK=MacieSfnS3QuarantineStack
    output() { aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
    MONITORED=$(output MonitoredBucketName)
    QUARANTINE=$(output QuarantineBucketName)
    SM_ARN=$(output StateMachineArn)
    JOB_ID=$(output DiscoveryJobId)
    KEY=sample/synthetic-customer-record.txt
    ```

2. Wait for the first job run. The job was created with the sample object already in the bucket. Repeat this command until `jobStatus` is `IDLE` and `lastRunTime` has a value, which means the first run is complete and the next scheduled run is pending:
    ```bash
    aws macie2 describe-classification-job --job-id "${JOB_ID}" --region "${REGION}" --query '{jobStatus:jobStatus,lastRunTime:lastRunTime}'
    ```

3. Find the workflow execution that Macie's finding started and print the states it passed through. The high-severity path includes `QuarantineObject`:
    ```bash
    EXEC_ARN=$(aws stepfunctions list-executions --state-machine-arn "${SM_ARN}" --region "${REGION}" --query 'executions[0].executionArn' --output text)
    aws stepfunctions describe-execution --execution-arn "${EXEC_ARN}" --region "${REGION}" --query status --output text
    aws stepfunctions get-execution-history --execution-arn "${EXEC_ARN}" --region "${REGION}" --query 'events[?stateEnteredEventDetails!=`null`].stateEnteredEventDetails.name' --output text
    ```

4. Check that the object is gone from every version in the monitored bucket. The first number is the count of versions, the second is the count of delete markers, and both must be 0:
    ```bash
    aws s3api list-object-versions --bucket "${MONITORED}" --prefix "${KEY}" --region "${REGION}" --query '[length(Versions || `[]`), length(DeleteMarkers || `[]`)]'
    ```

5. Check that the object is in the quarantine bucket:
    ```bash
    aws s3 ls "s3://${QUARANTINE}/quarantined/" --recursive --region "${REGION}"
    ```

6. Quarantine your own file. Create a file with a published test card number, upload it, and start a one-time job so you do not wait for the next daily run. Wait until `describe-classification-job` shows `jobStatus` `COMPLETE` for the job ID that `create-classification-job` prints, then set `KEY=uploads/macie-test-record.txt` and repeat steps 3 to 5. Step 3 reads the newest execution, so it shows the new object only after that run:
    ```bash
    cat > /tmp/macie-test-record.txt <<'EOF'
    Synthetic test record. The value below is a published test card number, not real data.
    Credit card number: 4242 4242 4242 4242
    EOF
    aws s3 cp /tmp/macie-test-record.txt "s3://${MONITORED}/uploads/macie-test-record.txt" --region "${REGION}"
    ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
    aws macie2 create-classification-job --job-type ONE_TIME --name "${STACK}-one-time-$(date +%s)" --region "${REGION}" \
      --s3-job-definition "{\"bucketDefinitions\":[{\"accountId\":\"${ACCOUNT}\",\"buckets\":[\"${MONITORED}\"]}]}"
    ```

7. Check the medium and low severity paths. Macie assigns the severity, so start the workflow with sample finding events instead. Score 2 tags the object and score 1 only sends the notification:
    ```bash
    aws s3 cp /tmp/macie-test-record.txt "s3://${MONITORED}/uploads/tag-me.txt" --region "${REGION}"
    for SCORE in 2 1; do
      DESC=$([ "${SCORE}" = 2 ] && echo Medium || echo Low)
      aws stepfunctions start-execution --state-machine-arn "${SM_ARN}" --region "${REGION}" --name "sample-${DESC}-$(date +%s)" \
        --input "{\"detail\":{\"id\":\"sample-${DESC}\",\"type\":\"SensitiveData:S3Object/Financial\",\"severity\":{\"score\":${SCORE},\"description\":\"${DESC}\"},\"resourcesAffected\":{\"s3Bucket\":{\"name\":\"${MONITORED}\"},\"s3Object\":{\"key\":\"uploads/tag-me.txt\"}},\"classificationDetails\":{\"result\":{\"sensitiveData\":[{\"category\":\"FINANCIAL_INFORMATION\"}]}}}}" \
        --query executionArn --output text
    done
    aws s3api get-object-tagging --bucket "${MONITORED}" --key uploads/tag-me.txt --region "${REGION}"
    ```
    Run `get-execution-history` as in step 3 on each execution ARN: score 2 passes through `TagObject`, score 1 passes through neither `TagObject` nor `QuarantineObject`.

## Cleanup

> **Warning**: Destroying this stack deletes all objects in both buckets, cancels the discovery job, and deletes the Macie session resource if the stack created it. Disabling Macie in a Region deletes its findings and jobs there, so use an existing session if you need them. Back up any data you need first.

1. Delete the stack. Set `REGION` again if you use a new terminal:
    ```bash
    AWS_REGION="${REGION}" npx cdk destroy
    ```
2. Cancel the one-time job from Testing step 6 if it is still running. Use the `jobId` that `create-classification-job` returned. A job that has finished needs no action. When the stack created the Macie session, step 1 already disabled Macie in the Region, and the command then fails with `Macie is not enabled`:
    ```bash
    aws macie2 update-classification-job --job-id <ONE_TIME_JOB_ID> --job-status CANCELLED --region "${REGION}"
    ```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
