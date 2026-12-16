# Check IAM role policy changes with IAM Access Analyzer and AWS Step Functions

This pattern checks every inline policy that is written to an AWS Identity and Access Management (IAM) role whose name starts with a prefix that you choose. An Amazon EventBridge rule matches the `PutRolePolicy` call that AWS CloudTrail records and starts an AWS Step Functions workflow. The workflow sends the policy document to the `CheckAccessNotGranted` API of AWS Identity and Access Management Access Analyzer (IAM Access Analyzer) and publishes an Amazon SNS notification when the policy might allow any action on a list that you choose. The pattern only notifies by default. Removing the policy is an opt-in setting.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/accessanalyzer-sfn-typescript-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [Node.js](https://nodejs.org/en/download/) installed
* [AWS Cloud Development Kit](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html) (AWS CDK) v2 installed
* A sandbox account. The workflow checks every matching policy change in the account, and the optional removal step deletes IAM policies.
* An AWS CloudTrail trail that is logging. EventBridge only receives `AWS API Call via CloudTrail` events when a trail is enabled and logging ([documentation](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-service-event-cloudtrail.html)). The pattern does not create a trail. To see whether your account has one, run these commands:
    ```
    aws cloudtrail describe-trails --region us-east-1 --query 'trailList[].[Name,TrailARN,IsMultiRegionTrail,IncludeGlobalServiceEvents]' --output table
    aws cloudtrail get-trail-status --region us-east-1 --name <trail ARN> --query IsLogging
    ```
    `IsLogging` must be `true`. IAM events are global service events, so `IncludeGlobalServiceEvents` must be `true`, and the trail must be a multi-Region trail or a single-Region trail in us-east-1 ([documentation](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-concepts.html#cloudtrail-concepts-global-service-events)). The trail must also log write management events ([documentation](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/logging-management-events-with-cloudtrail.html)).

## Supported Regions

Deploy the stack in us-east-1 (US East (N. Virginia)). IAM is a global service, and EventBridge only receives events for its API calls in that Region ([documentation](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-troubleshooting.html#eb-rule-did-not-trigger-iam)). A rule in any other Region would never match, so the stack stops with an error there.

## How it works

1. A `PutRolePolicy` call on a role whose name starts with the configured prefix is recorded by CloudTrail and delivered to the default event bus in us-east-1.
2. An EventBridge rule starts an AWS Step Functions Standard workflow with the event as input. Events that cannot be delivered go to an Amazon SQS dead-letter queue.
3. The workflow passes the policy document in the event to the IAM Access Analyzer `CheckAccessNotGranted` API with an AWS SDK service integration. No AWS Lambda function is needed.
4. `PASS` ends the workflow. `FAIL` is published to Amazon SNS as `POLICY_FAILS_CHECK`. A policy that cannot be checked is published as `POLICY_NOT_EVALUATED`, and the execution ends in a `Fail` state. With `enableRemediation` set to `true`, a failing policy on a role with the prefix is also deleted (see Important Notes for the limits).

## Important Notes

* The actions to block are listed in `lib/accessanalyzer-sfn-stack.ts`. A `FAIL` means the policy might allow any of them. Change the list to match your own standards.
* Removal deletes the policy by name and does not restore anything. If the call replaced a policy with the same name, that earlier policy is lost. It only works for a role without a path whose name has the prefix in exactly the configured case. For any other matching role, the policy is reported and stays.
* AWS CloudFormation, and so the AWS CDK, also writes inline role policies with `PutRolePolicy`, so choose a prefix that only your test roles use. Role names are not case sensitive, and the rule matches the prefix in any case.
* The check runs after the policy is in effect, so the pattern is detective, not preventive. To check policies before you deploy them, see the [IAM Access Analyzer custom policy check samples](https://github.com/aws-samples/iam-access-analyzer-custom-policy-check-samples).
* AWS services deliver events to CloudTrail on a best-effort basis ([documentation](https://docs.aws.amazon.com/eventbridge/latest/ref/events-ref-cloudtrail.html)), so in rare cases an event is not delivered and no check runs. If you need completeness, pair this pattern with a periodic review, for example IAM Access Analyzer findings or AWS Config.
* Only `PutRolePolicy` is matched. `AttachRolePolicy` (including an AWS managed policy such as `AdministratorAccess`), `CreatePolicyVersion`, `SetDefaultPolicyVersion`, `PutUserPolicy`, `PutGroupPolicy` and `UpdateAssumeRolePolicy` are not.

## Deployment Instructions

1. Clone the repository:
    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    cd serverless-patterns/accessanalyzer-sfn/typescript/cdk
    ```
2. Install the dependencies:
    ```
    npm install
    ```
3. Use us-east-1 for the AWS CDK commands:
    ```
    export AWS_REGION=us-east-1
    ```
4. If this account and Region have never been used with the AWS CDK, bootstrap them once. The stack needs the bootstrap resources:
    ```
    npx cdk bootstrap
    ```
5. Deploy the stack. It runs in notify-only mode:
    ```
    npx cdk deploy
    ```
6. Note the stack outputs: `StateMachineArn`, `TopicArn`, `LogGroupName`, `RoleNamePrefix` and `Mode`.

Settings are AWS CDK context values, set with `-c name=value` on `cdk deploy` or in `cdk.json`:

| Context value | Default | Meaning |
| --- | --- | --- |
| `roleNamePrefix` | `guardrail-demo-` | Only roles whose name starts with this prefix are checked. It must be 4 to 40 IAM role name characters and cannot contain a wildcard. |
| `enableRemediation` | `false` | When `true`, a policy that fails the check is deleted with `iam:DeleteRolePolicy`. Only the exact value `true` turns it on. The `Mode` output shows which mode is deployed. |

## Testing

Run the commands from the pattern directory. The test files are in the `test` folder, and the role name must start with the prefix, `guardrail-demo-` by default. Read the stack outputs first, and again if you open a new terminal:

```
out() { aws cloudformation describe-stacks --region us-east-1 --stack-name AccessAnalyzerSfnStack --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
SM=$(out StateMachineArn); TOPIC=$(out TopicArn)
```

This helper shows the newest execution with its start time, its status and the states it entered. EventBridge needs a moment to deliver an event, so run it again until the start time is new. An error or `None` means that no execution has started yet:

```
latest() {
  EXEC=$(aws stepfunctions list-executions --region us-east-1 --state-machine-arn $SM --query 'executions[0].executionArn' --output text)
  aws stepfunctions describe-execution --region us-east-1 --execution-arn $EXEC --query '[startDate,status]' --output text
  aws stepfunctions get-execution-history --region us-east-1 --execution-arn $EXEC --query 'events[?contains(type, `StateEntered`)].stateEnteredEventDetails.name' --output text
}
```

1. Subscribe an email address to the topic and confirm the subscription from the email that Amazon SNS sends:
    ```
    aws sns subscribe --region us-east-1 --topic-arn $TOPIC --protocol email --notification-endpoint you@example.com
    ```
1. Create the test role. `CreateRole` does not start the workflow:
    ```
    aws iam create-role --role-name guardrail-demo-test --assume-role-policy-document file://test/trust-policy.json
    ```
1. Write the compliant policy, then run `latest`:
    ```
    aws iam put-role-policy --role-name guardrail-demo-test --policy-name compliant --policy-document file://test/compliant-policy.json
    ```
    Expected: the status is `SUCCEEDED`, the last state is `PolicyCompliant`, and no email is sent.
1. Write the blocked policy, which allows `iam:CreateAccessKey`, then run `latest`:
    ```
    aws iam put-role-policy --role-name guardrail-demo-test --policy-name blocked --policy-document file://test/blocked-policy.json
    ```
    Expected: the status is `SUCCEEDED`, the last state is `NotifyViolation`, and you receive an email with a JSON message. It has `status` set to `POLICY_FAILS_CHECK` and `policyRemoved` set to `false`.
1. Notify-only mode leaves the policy in place:
    ```
    aws iam list-role-policies --role-name guardrail-demo-test
    ```
    Expected: `compliant` and `blocked` are both listed.
1. A role outside the prefix does not start the workflow. Create the role `other-demo-test` and write the blocked policy to it:
    ```
    aws iam create-role --role-name other-demo-test --assume-role-policy-document file://test/trust-policy.json
    aws iam put-role-policy --role-name other-demo-test --policy-name blocked --policy-document file://test/blocked-policy.json
    ```
    Expected: no new execution starts. After a few minutes, `latest` still shows the execution from the blocked-policy step.
1. A policy that cannot be checked. Start an execution by hand with a document that is not valid JSON:
    ```
    EXEC=$(aws stepfunctions start-execution --region us-east-1 --state-machine-arn $SM --query executionArn --output text --input '{"detail":{"eventID":"manual-1","requestParameters":{"roleName":"guardrail-demo-test","policyName":"x","policyDocument":"not json"}}}')
    sleep 10
    aws stepfunctions describe-execution --region us-east-1 --execution-arn $EXEC --query '{status:status,error:error}'
    aws stepfunctions get-execution-history --region us-east-1 --execution-arn $EXEC --query 'events[?contains(type, `StateEntered`)].stateEnteredEventDetails.name' --output text
    aws stepfunctions get-execution-history --region us-east-1 --execution-arn $EXEC --query "events[?type=='TaskFailed'].taskFailedEventDetails.[error,cause]" --output text
    ```
    Expected: the status is `FAILED` with the error `PolicyNotEvaluated`, the last state is `PolicyNotEvaluated`, and the failed task shows the error `AccessAnalyzer.ValidationException`.
1. Optional, to test removal. Redeploy with removal turned on, write the blocked policy again, and run `latest`:
    ```
    AWS_REGION=us-east-1 npx cdk deploy -c enableRemediation=true
    aws iam put-role-policy --role-name guardrail-demo-test --policy-name blocked --policy-document file://test/blocked-policy.json
    ```
    Expected: the last state is `NotifyRemoved`, you receive an email with `status` set to `POLICY_REMOVED`, and `aws iam list-role-policies --role-name guardrail-demo-test` no longer lists `blocked`. To return to notify-only mode, run `AWS_REGION=us-east-1 npx cdk deploy`.

The log group in the `LogGroupName` output holds the state transitions and errors. The stack turns execution data off, so the policy documents are not logged.

## Cleanup

1. Delete the test policies and the test roles. A command for a policy that no longer exists returns an error, which is expected after removal mode:
    ```
    aws iam delete-role-policy --role-name guardrail-demo-test --policy-name compliant
    aws iam delete-role-policy --role-name guardrail-demo-test --policy-name blocked
    aws iam delete-role --role-name guardrail-demo-test
    aws iam delete-role-policy --role-name other-demo-test --policy-name blocked
    aws iam delete-role --role-name other-demo-test
    ```
1. Delete the stack. The log group and the other resources are removed with it:
    ```
    AWS_REGION=us-east-1 npx cdk destroy
    ```
1. Confirm that the stack has been deleted:
    ```
    aws cloudformation describe-stacks --region us-east-1 --stack-name AccessAnalyzerSfnStack
    ```
    Expected: an error that the stack does not exist.

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
