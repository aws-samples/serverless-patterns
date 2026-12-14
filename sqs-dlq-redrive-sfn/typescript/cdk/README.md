# Amazon SQS dead-letter queue redrive with AWS Step Functions approval and throttling

This pattern deploys an Amazon CloudWatch alarm on the depth of an Amazon SQS dead-letter queue (DLQ). An Amazon EventBridge rule starts an AWS Step Functions workflow when the alarm changes to ALARM. The workflow sends an approval request to a second Amazon SQS queue (the approval inbox) and waits for a task token callback, calls the Amazon SQS `StartMessageMoveTask` API at a fixed rate, polls `ListMessageMoveTasks` until the move task ends, and returns the last move task as the execution output.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/sqs-dlq-redrive-sfn-typescript-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example. The CloudWatch alarm is billed while the stack exists, even when no message arrives.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) version 2 installed and configured (the commands below were written against 2.31.3)
* [Node.js](https://nodejs.org/en/download/) installed
* [AWS CDK v2](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html), with your account and Region bootstrapped (`npx cdk bootstrap`). The commands below use `npx cdk`, which runs the CDK CLI version this project installs, so no global install is needed.
* [Git](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git) and [jq](https://jqlang.github.io/jq/) installed (jq is available in AWS CloudShell)

## Supported Regions

The stack takes the Region from your AWS CLI configuration and uses no Region-specific setting. Check that the [Amazon SQS dead-letter queue redrive](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-configure-dead-letter-queue-redrive.html) feature and the other services are available in your Region before you deploy. The pattern was tested in us-west-2.

## How it works

1. A source queue sends a message to the DLQ after two receives without a delete. The DLQ must be the dead-letter queue of another Amazon SQS queue, because `StartMessageMoveTask` does not accept a DLQ that is fed by AWS Lambda or Amazon SNS.
2. A CloudWatch alarm watches `ApproximateNumberOfMessagesVisible` on the DLQ. An Amazon EventBridge rule starts the workflow when the alarm changes to ALARM. The rule's role can only call `states:StartExecution` on this state machine, and events the rule cannot deliver go to a small queue.
3. The workflow sends a message to the approval inbox (`ApprovalInboxUrl` output) with the task token, the execution ID and a short text, and waits up to one hour. An approver reads the message and calls `send-task-success` to approve. `send-task-failure` or the timeout ends the execution in the `NotApproved` Fail state and leaves the DLQ untouched.
4. After approval the workflow calls `StartMessageMoveTask` with `MaxNumberOfMessagesPerSecond` (5 by default) and no `DestinationArn`, so each message returns to the queue it came from. The workflow then waits 10 seconds and calls `ListMessageMoveTasks` until the status is neither `RUNNING` nor `CANCELLING`, with at most 60 polls.
5. Only `COMPLETED` ends in the `RedriveCompleted` Succeed state, whose output is the last move task. Any other end state, a failed API call or the poll limit ends in the `RedriveNotCompleted` Fail state, with the last status and failure reason in its cause. The state machine holds the approval gate, the speed limit and the completion check, and no AWS Lambda function sits in the request path.

## Important Notes

* EventBridge receives the alarm event only on the change to ALARM. Send messages after the deploy, and wait until the alarm is back to OK between runs (about 4 minutes after the DLQ was emptied in the test run). A rejected or timed-out run leaves the DLQ non-empty and the alarm in ALARM, so no new execution starts until you empty the DLQ and the alarm returns to OK.
* Amazon SQS allows one active move task per queue. If a second execution is approved while a task is running, `StartMessageMoveTask` fails with `Sqs.SqsException: There is already a task running. Only one active task is allowed for a source queue arn at a given time.`, and that execution ends in `RedriveNotCompleted`. A failed or timed out call is reported as the status `START_NOT_CONFIRMED` or `STATUS_UNKNOWN` in the cause of the `RedriveNotCompleted` Fail state.
* The poll loop stops after 60 polls (about 10 minutes). The move task is not cancelled when the loop stops: it keeps running, for up to 36 hours per the Amazon SQS documentation. For a larger queue raise `MAX_POLLS` or the speed, check progress with `aws sqs list-message-move-tasks`, and stop a running task with `aws sqs cancel-message-move-task`.
* The approval message carries the task token. Anyone who can read the approval inbox and has `states:SendTaskSuccess` can approve, so scope `sqs:ReceiveMessage` on the inbox to the approvers. The token is also part of the JSON that the workflow passes to the Amazon SQS task, which Step Functions records in the execution history (the `TaskScheduled` event), so scope `states:GetExecutionHistory` on this state machine to the approvers too. Approval checks the token only, not who sends it. Delete the message after use or purge the inbox between runs: a stale message holds the token of an earlier execution, and tokens of finished executions are rejected.
* Redriven messages are new messages with a new message ID and a reset retention period. The workflow log group (`StateMachineLogGroup` output) records errors only. Change the speed with `-c maxMessagesPerSecond=<1 to 500>`. The poll interval, poll limit and approval timeout are constants at the top of `lib/sqs-dlq-redrive-sfn-stack.ts`. The pattern sends no notification; an Amazon SNS or email notification can be added, for example as an alarm action, without changing the workflow.

## Deployment Instructions

1. Clone the repository:
    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    cd serverless-patterns/sqs-dlq-redrive-sfn/typescript/cdk
    ```

2. Install dependencies, bootstrap the account and Region once, then deploy (the stack outputs the queue URLs, the state machine ARN, the alarm name and the log group name):
    ```bash
    npm install
    npx cdk bootstrap
    npx cdk deploy
    ```

## Testing

1. Run this block first, and again in any new terminal. It only defines variables and helpers:
    ```bash
    out() { aws cloudformation describe-stacks --stack-name SqsDlqRedriveSfnStack --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
    SOURCE_URL=$(out SourceQueueUrl); DLQ_URL=$(out DeadLetterQueueUrl); INBOX_URL=$(out ApprovalInboxUrl); SM_ARN=$(out StateMachineArn)
    DLQ_ARN=$(aws sqs get-queue-attributes --queue-url "$DLQ_URL" --attribute-names QueueArn --query Attributes.QueueArn --output text)
    depth() { aws sqs get-queue-attributes --queue-url "$1" --attribute-names ApproximateNumberOfMessages --query Attributes.ApproximateNumberOfMessages --output text; }
    # Send $1 messages, then receive each one without deleting it until the source queue dead-letters it
    fail_messages() {
      for i in $(seq 1 "$1"); do aws sqs send-message --queue-url "$SOURCE_URL" --message-body "order-$i" > /dev/null; done
      for i in $(seq 1 $(( $1 / 2 + 6 ))); do aws sqs receive-message --queue-url "$SOURCE_URL" --max-number-of-messages 10 --visibility-timeout 1 --wait-time-seconds 2 > /dev/null; done
    }
    # Wait for the alarm to start an execution: sets EXEC to its ARN (prints None after about 10 minutes)
    wait_execution() { for i in $(seq 1 30); do EXEC=$(aws stepfunctions list-executions --state-machine-arn "$SM_ARN" --status-filter RUNNING --query 'executions[0].executionArn' --output text)
        [ "$EXEC" != None ] && break; sleep 20; done; echo "$EXEC"; }
    # Read one approval request: sets TOKEN and HANDLE and prints the request without the token
    read_approval() {
      local MSG; MSG=$(aws sqs receive-message --queue-url "$INBOX_URL" --wait-time-seconds 20 --output json)
      TOKEN=$(jq -r '.Messages[0].Body | fromjson | .taskToken' <<< "$MSG" 2>/dev/null)
      [ -z "$TOKEN" ] && { echo "no approval message yet" >&2; return 1; }
      HANDLE=$(jq -r '.Messages[0].ReceiptHandle' <<< "$MSG"); jq -r '.Messages[0].Body | fromjson | del(.taskToken)' <<< "$MSG"
    }
    ```

2. Dead-letter 20 messages. Expected: the DLQ depth reaches 20 (it is approximate; wait a minute and run `depth "$DLQ_URL"` again if it stays lower):
    ```bash
    fail_messages 20; depth "$DLQ_URL"
    ```

3. Wait for the alarm to start the workflow (about 1 to 5 minutes). `wait_execution` prints the execution ARN after it finds a RUNNING execution, or `None` after about 10 minutes:
    ```bash
    wait_execution
    ```

4. Read the approval request and approve it. Expected: the request lists the execution ARN, the queue names and the speed; `send-task-success` prints nothing:
    ```bash
    read_approval
    aws stepfunctions send-task-success --task-token "$TOKEN" --task-output '{}' && aws sqs delete-message --queue-url "$INBOX_URL" --receipt-handle "$HANDLE"
    ```

5. Read the effect from the queues and the move task, not from the execution status. At 5 messages per second the move of 20 messages is over in a few seconds, but Amazon SQS reports the status and the counters with a delay: in the test run the first poll (10 seconds after the start) still read `RUNNING` with 16 messages moved and the second poll read `COMPLETED`, so this run does not show the speed limit (step 7 does). Expected after about 30 seconds: `COMPLETED`, 20 moved, speed 5, source queue depth 20, execution `SUCCEEDED` with the move task as its output. The DLQ depth is an approximate counter and can still show a few messages (15 in the test run); run `depth "$DLQ_URL"` again after a minute to see 0:
    ```bash
    sleep 30; aws sqs list-message-move-tasks --source-arn "$DLQ_ARN" --query 'Results[0].[Status,ApproximateNumberOfMessagesMoved,MaxNumberOfMessagesPerSecond]' --output text
    depth "$DLQ_URL"; depth "$SOURCE_URL"
    aws stepfunctions describe-execution --execution-arn "$EXEC" --query '[status,output]' --output text
    ```

6. Test the reject path. Empty the source queue so the redriven messages are not dead-lettered again, wait until the alarm is back to OK (about 4 minutes in the test run), then dead-letter 5 messages, wait for the new execution and reject. Expected: the execution ends `FAILED` with error `NotApproved` and the DLQ depth stays at 5:
    ```bash
    aws sqs purge-queue --queue-url "$SOURCE_URL"
    aws cloudwatch describe-alarms --alarm-names "$(out AlarmName)" --query 'MetricAlarms[0].StateValue' --output text
    fail_messages 5; wait_execution
    read_approval
    aws stepfunctions send-task-failure --task-token "$TOKEN" --error Rejected --cause "Not now"
    aws sqs delete-message --queue-url "$INBOX_URL" --receipt-handle "$HANDLE"
    aws stepfunctions describe-execution --execution-arn "$EXEC" --query '[status,error]' --output text; depth "$DLQ_URL"
    ```

7. Optional: see the speed limit. From the pattern folder, empty both queues, wait until the alarm reads OK, deploy with a speed of 1 per second, dead-letter 60 messages (about 8 minutes in the test run), approve as in step 4 and sample the source queue every 5 seconds. Expected: the move task ends `COMPLETED` after about 70 seconds with 60 messages moved at speed 1. The depth counter is approximate and not monotonic (10, 20, 10, 30, 30, 20, 53, 60 in the test run); the progress is clearer in the execution history, where the moved count read 10, 20, 35, 42, 43, 53 and 60 at polls 10 seconds apart. A plain `npx cdk deploy` afterwards restores the default speed:
    ```bash
    aws sqs purge-queue --queue-url "$DLQ_URL"; aws sqs purge-queue --queue-url "$SOURCE_URL"; aws cloudwatch describe-alarms --alarm-names "$(out AlarmName)" --query 'MetricAlarms[0].StateValue' --output text
    npx cdk deploy -c maxMessagesPerSecond=1
    fail_messages 60; wait_execution
    read_approval && aws stepfunctions send-task-success --task-token "$TOKEN" --task-output '{}' && aws sqs delete-message --queue-url "$INBOX_URL" --receipt-handle "$HANDLE"
    for i in $(seq 1 14); do depth "$SOURCE_URL"; sleep 5; done
    ```

## Cleanup

Delete the stack. This permanently deletes the four queues with their messages and the workflow log group. The stack creates nothing outside CloudFormation, and the commands above create nothing else. Expected for the second command: a `does not exist` error.
```bash
npx cdk destroy
aws cloudformation describe-stacks --stack-name SqsDlqRedriveSfnStack --query 'Stacks[0].StackStatus' --output text
```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
