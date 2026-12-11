# Promote an AWS Lambda alias when a new version becomes active, with Amazon EventBridge and AWS Step Functions

This pattern uses the AWS Lambda function state events in Amazon EventBridge to promote a new version as soon as it is ready. When a published version of the function becomes active, Lambda sends an `Event Function Version Activated` event to the default event bus. An EventBridge rule starts an AWS Step Functions workflow that invokes that exact version with a smoke test and moves the `live` alias to it only if the test passes and the version is newer than the one the alias points to. A failed smoke test, and the `Activation Failed` and `Update Failed` events of the function, go to an Amazon SNS topic.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/lambda-version-events-sfn-alias-promotion-typescript-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [Node.js](https://nodejs.org/en/download/) and npm installed
* AWS CDK v2, with your account and Region bootstrapped (`npx cdk bootstrap`). The commands below use `npx cdk`, which runs the CDK CLI version this project installs, so no global install is needed.

## Supported Regions

The [announcement](https://aws.amazon.com/about-aws/whats-new/2026/11/aws-lambda-function-state-events/) says the function state events are available in all commercial AWS Regions. The stack has no Region-specific values, and its ARNs use the partition, Region and account of the stack. It was tested in us-west-2 and eu-central-1.

## How it works

1. You publish a version of the function, for example with `aws lambda publish-version`. When the version is ready to invoke, Lambda sends an `Event Function Version Activated` event to the default bus. Its `resources` field holds the qualified ARN of the version, which is the only place the event carries the version number. The events are free, and there is nothing to turn on ([documentation](https://docs.aws.amazon.com/lambda/latest/dg/monitoring-eventbridge-function-state.html)).
2. The `VersionActivatedRule` matches that detail type, `detail.action` `PublishVersion` and a `resources` prefix of this function's ARN followed by `:`, so events of other functions and the `$LATEST` events of update calls do not match. Its target is the state machine.
3. `ReadVersion` takes the version from the end of `resources[0]`. Anything that is not a numeric version of this function ends in `NotAVersion` (output `ignored`).
4. `GetAlias` reads the `live` alias. The documentation says events are delivered at least once and can arrive out of order, so the `NewerThanAlias?` choice continues only when the new version is higher than the alias version. A duplicate or older event ends in `NotNewer` (output `skipped`) and never moves the alias back.
5. `SmokeTest` invokes the qualified ARN of the new version with a test payload, through the optimized `lambda:invoke` integration. The demo function returns `{"ok": true}` only while its `HEALTHY` environment variable is `true`.
6. If the result has `ok` set to `true`, `UpdateAlias` calls `lambda:UpdateAlias` through the AWS SDK integration with the `RevisionId` from `GetAlias`. If another execution moved the alias in between, Lambda rejects the call with `PreconditionFailedException` and the workflow reads the alias again.
7. A failed smoke test, or an error that remains after the retries of transient errors, publishes a message to the topic and ends in the `NotPromoted` Fail state with the error and cause. An execution that reaches the 5-minute workflow timeout ends without a message.
8. A second rule, `VersionFailureRule`, sends `Event Function Version Activation Failed` and `Event Function Version Update Failed` events of this function straight to the topic.

## Important Notes

* Compared with AWS CodeDeploy traffic shifting (AWS SAM `DeploymentPreference` or the CDK `LambdaDeploymentGroup`): CodeDeploy shifts traffic gradually with alarms, as part of a deployment it runs. This pattern reacts to a version published with the `PublishVersion` API, whichever tool makes that call, and promotes all at once after one smoke test, with no CodeDeploy application.
* The stack creates the alias on version 1. After that the workflow owns the alias. A later `cdk deploy` does not publish a version or move the alias back, but AWS CloudFormation drift detection can report the alias as drifted. Changing the function in the stack only updates `$LATEST`. Nothing is promoted until a version is published.
* The rule matches only events whose `action` is `PublishVersion`. The documentation says `action` names the API call that started the change, so a version published by the `Publish` option of `CreateFunction` or `UpdateFunctionCode` (for example `aws lambda update-function-code --publish`) is not expected to start the workflow and is not promoted. Publish versions with `publish-version`.
* The pattern is written for an on-demand function. The `Active Non Invocable`, `Deactivating` and `Deactivated` events of Lambda Managed Instances are not used.
* Nothing in the stack is reachable from outside the account. The state machine role can invoke only qualified ARNs of this function and update only its aliases. A principal that may call `states:StartExecution` can start the workflow with a made-up event, but only a published version of this function that passes the smoke test can be promoted.
* Neither rule target has a dead-letter queue, which keeps the pattern at four services. The state machine target retries delivery 4 times within one hour, and the topic target keeps the EventBridge default of 24 hours and up to 185 attempts. After that EventBridge drops the event. A lost event leaves the alias where it was. Publishing the next version, or starting an execution with the event, promotes again.

## Deployment Instructions

1. Clone the repository:
    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    cd serverless-patterns/lambda-version-events-sfn-alias-promotion/typescript/cdk
    ```
2. Install the dependencies:
    ```bash
    npm install
    ```
3. If this account and Region have never been used with the AWS CDK, bootstrap them once:
    ```bash
    npx cdk bootstrap
    ```
4. Deploy the stack:
    ```bash
    npx cdk deploy
    ```
5. Note the outputs: `FunctionName`, `StateMachineArn`, `NotificationTopicArn`, `FailureRuleName`, `FunctionLogGroupName` and `StateMachineLogGroupName`. Testing reads them with the AWS CLI.

## Testing

Run the commands from the pattern directory, in the Region your AWS CLI uses. Run step 1 again in any new terminal.

1. Read the stack outputs. Expected: the alias points to version `1`.
    ```bash
    out() { aws cloudformation describe-stacks --stack-name LambdaVersionEventsSfnAliasPromotionStack --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
    FN=$(out FunctionName); SM=$(out StateMachineArn); TOPIC=$(out NotificationTopicArn)
    ARN=$(aws lambda get-function --function-name $FN --query Configuration.FunctionArn --output text)
    aws lambda get-alias --function-name $FN --name live --query FunctionVersion --output text
    ```
2. Optional: subscribe an email address (replace `you@example.com`) to the topic and confirm the subscription from the email, so that step 4 sends you a message:
    ```bash
    aws sns subscribe --topic-arn $TOPIC --protocol email --notification-endpoint you@example.com
    ```
3. Publish a good version. Lambda publishes a new version only when the code or configuration changed, so change `RELEASE` first. Wait about 15 seconds, then read the newest execution and invoke the alias. If `EX` is `None` or the newest execution is still an older one, run the `EX=` and `describe-execution` commands again. Expected: `InProgress` from the update, version `2`, an execution `SUCCEEDED` whose output has `result` `promoted`, `functionVersion` `2` and `previousVersion` `1`, and the alias invoke shows `ExecutedVersion` `2` and a response with `"ok":true` and `"version":"2"`:
    ```bash
    aws lambda update-function-configuration --function-name $FN --environment "Variables={HEALTHY=true,RELEASE=r2}" --query LastUpdateStatus --output text
    aws lambda wait function-updated --function-name $FN
    aws lambda publish-version --function-name $FN --query Version --output text
    sleep 15
    EX=$(aws stepfunctions list-executions --state-machine-arn $SM --max-results 1 --query "executions[0].executionArn" --output text)
    aws stepfunctions describe-execution --execution-arn $EX --query "[status,output]" --output text
    aws lambda invoke --function-name $FN --qualifier live /tmp/response.json --query ExecutedVersion --output text && cat /tmp/response.json
    ```
4. Publish a bad version. Expected: `InProgress` from the update, version `3`, an execution `FAILED` with error `SmokeTestFailed`, the alias still on `2`, and an email if you subscribed in step 2:
    ```bash
    aws lambda update-function-configuration --function-name $FN --environment "Variables={HEALTHY=false,RELEASE=r3}" --query LastUpdateStatus --output text
    aws lambda wait function-updated --function-name $FN
    aws lambda publish-version --function-name $FN --query Version --output text
    sleep 15
    EX=$(aws stepfunctions list-executions --state-machine-arn $SM --max-results 1 --query "executions[0].executionArn" --output text)
    aws stepfunctions describe-execution --execution-arn $EX --query "[status,error]" --output text
    aws lambda get-alias --function-name $FN --name live --query FunctionVersion --output text
    ```
5. Replay an old event, as a late delivery would. Start the workflow with the ARN of version 1. Expected: `SUCCEEDED` with an output that has `result` `skipped`, `functionVersion` `1` and `aliasVersion` `2`:
    ```bash
    EX=$(aws stepfunctions start-execution --state-machine-arn $SM --input "{\"resources\":[\"${ARN}:1\"]}" --query executionArn --output text)
    sleep 5
    aws stepfunctions describe-execution --execution-arn $EX --query "[status,output]" --output text
    ```
6. Check the failure rule against a sample `Update Failed` event. This tests the event pattern only; it does not produce a real failure event. Expected: `{"Result": true}`:
    ```bash
    PATTERN=$(aws events describe-rule --name $(out FailureRuleName) --query EventPattern --output text)
    REGION=$(echo $ARN | cut -d: -f4); ACCT=$(echo $ARN | cut -d: -f5)
    aws events test-event-pattern --output json --event-pattern "$PATTERN" --event "{\"id\":\"1\",\"detail-type\":\"Event Function Version Update Failed\",\"source\":\"aws.lambda\",\"account\":\"$ACCT\",\"time\":\"2026-01-01T00:00:00Z\",\"region\":\"$REGION\",\"resources\":[\"${ARN}:\$LATEST\"],\"detail\":{\"action\":\"UpdateFunctionConfiguration\",\"lastUpdateStatus\":\"Failed\"}}"
    ```

If an execution fails in another state, read its history with `aws stepfunctions get-execution-history --execution-arn $EX`. The state machine logs errors to the log group in the `StateMachineLogGroupName` output, and the function logs to the one in `FunctionLogGroupName`.

## Cleanup

1. Delete the stack. This deletes the function with all its published versions, the alias, the topic with its subscriptions and both log groups:
    ```bash
    npx cdk destroy
    ```
2. Delete the response file from Testing and confirm the stack is gone. Expected: `DELETE_COMPLETE`:
    ```bash
    rm -f /tmp/response.json
    aws cloudformation list-stacks --query "StackSummaries[?StackName=='LambdaVersionEventsSfnAliasPromotionStack'].StackStatus | [0]" --output text
    ```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
