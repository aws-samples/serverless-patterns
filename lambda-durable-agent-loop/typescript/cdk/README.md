# AWS Lambda durable functions agent loop in TypeScript

This pattern runs an agent loop in one AWS Lambda durable function, written in TypeScript and deployed with the AWS Cloud Development Kit (AWS CDK). Each tool call runs as a durable step. Read-only tools run in parallel. Before any tool that changes something runs, the function waits up to 20 minutes for a human to approve, and it costs no compute while it waits. If a write fails, the function undoes the finished writes in reverse order.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/lambda-durable-agent-loop-typescript-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [Node.js](https://nodejs.org/en/download/) 22 or later and npm. The AWS CDK and the Durable Execution SDK need it on your machine.
* An AWS Region where Lambda durable functions are available, such as `us-east-1`

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ```
    git clone https://github.com/aws-samples/serverless-patterns
    ```
1. Change directory to the pattern directory:
    ```
    cd serverless-patterns/lambda-durable-agent-loop/typescript/cdk
    ```
1. Install the dependencies:
    ```
    npm install
    ```
1. If you have never used the AWS CDK in this account and Region, bootstrap it once:
    ```
    npx cdk bootstrap
    ```
1. Deploy the stack:
    ```
    npx cdk deploy
    ```
1. Note the `AgentAliasArn` output. You use it to start runs.

## How it works

An agent loop asks a planner what to do next, runs the tools it picks, and repeats. A scripted planner stands in for a model, so the sample runs the same way every time. The sample reads an order and a customer, then refunds, emails and updates a ledger. Replace `plan` in `src/handler.ts` with a model call, and the tool stubs there with calls to your own services.

Each turn does this:

1. **Plan.** A durable step asks the planner for the next tool calls.
1. **Read.** Read-only tools run in `context.parallel`, one durable step each.
1. **Approve.** Tools that change something need approval. `context.waitForCallback` logs the callback ID and suspends the function until an approver answers or the timeout passes. An answer that is JSON with `"approved": true` approves, with or without spaces. A timeout, `"approved": false` or an answer that is not JSON means no approval, and nothing changes.
1. **Write.** After approval, each write runs as its own step, one at a time.
1. **Undo.** If a write fails after its retries, the function runs the undo of every finished write in reverse order, each as a durable step, and the run ends Failed.

A durable function saves each step result. When it resumes, it runs again from the start and skips the steps that already finished, so keep time, random values and API calls inside steps.

The same loop is what you might build on [Temporal](https://docs.temporal.io/activities), [DBOS](https://docs.dbos.dev/python/tutorials/workflow-tutorial), [Restate](https://docs.restate.dev/services/invocation/http) or [Azure Durable Functions](https://learn.microsoft.com/en-us/azure/azure-functions/durable/durable-functions-external-events). This pattern replaces them with one Lambda function and no servers to run. A `context.step` is like a Temporal Activity. `context.waitForCallback` is like an Azure Durable Functions external event. The execution name is like a DBOS workflow ID.

**Idempotency.** Start a run with `--durable-execution-name`. Lambda ignores a second start with the same name and payload. Every write and undo also receives the key `<execution name>#<step name>`. The key is the same on every retry and replay, so a service that honors idempotency keys ignores a repeated call. The stubs in `src/handler.ts` show where to pass it.

**Security.** The stack has no function URL, API or other endpoint. Only IAM principals can start a run or approve one. The function role has only the AWS managed policy `AWSLambdaBasicDurableExecutionRolePolicy`. Treat the callback ID as a credential, and limit who can read the function's logs. Tool arguments and results stay in the execution history for 7 days.

## Testing

Start a run with an execution name. Invoke asynchronously, so the run can wait:

```bash
AGENT=$(aws cloudformation describe-stacks --stack-name LambdaDurableAgentLoopStack \
  --query "Stacks[0].Outputs[?OutputKey=='AgentAliasArn'].OutputValue" --output text)
aws lambda invoke --function-name "$AGENT" --invocation-type Event \
  --durable-execution-name my-run-1 --cli-binary-format raw-in-base64-out \
  --payload '{"orderId":"order-1001","amount":25,"customerEmail":"customer@example.com"}' /dev/null
```

This is the same event as a JSON test event, for example in the Lambda console:

```json
{
  "orderId": "order-1001",
  "amount": 25,
  "customerEmail": "customer@example.com"
}
```

All fields are optional and have defaults. Two more fields change the run: `approvalTimeoutSeconds` shortens the approval wait (default 1200), and `simulateFailure` names a tool that fails, to show the undo. Example CLI events for those two:

```bash
# Fails the updateLedger tool after approval, so the refund and the email are undone
--payload '{"orderId":"order-1002","amount":40,"customerEmail":"customer@example.com","simulateFailure":"updateLedger"}'
# Waits only 60 seconds for approval
--payload '{"orderId":"order-1003","amount":15,"customerEmail":"customer@example.com","approvalTimeoutSeconds":60}'
```

Find the run and its callback ID. Wait about 10 seconds first:

```bash
FUNCTION=${AGENT%:live}
ARN=$(aws lambda list-durable-executions-by-function --function-name "$FUNCTION" \
  --durable-execution-name my-run-1 --query 'DurableExecutions[0].DurableExecutionArn' --output text)
CALLBACK_ID=$(aws lambda get-durable-execution-history --durable-execution-arn "$ARN" --include-execution-data \
  --query 'Events[?CallbackStartedDetails].CallbackStartedDetails.CallbackId | [-1]' --output text)
```

Approve the run, or send `{"approved":false}` to reject it:

```bash
aws lambda send-durable-execution-callback-success --callback-id "$CALLBACK_ID" \
  --cli-binary-format raw-in-base64-out --result '{"approved":true}'
```

Check the result. The status is `SUCCEEDED` with a message that the refund was issued and the email sent:

```bash
aws lambda get-durable-execution --durable-execution-arn "$ARN" --include-execution-data \
  --query '{Status: Status, Result: Result, Error: Error.ErrorMessage}'
```

To try the other paths, use a new execution name each time:

* **Failure and undo.** Start with the `simulateFailure` event shown earlier and approve. The status is `FAILED`, the error is `updateLedger failed`, and the execution history shows the undo steps in reverse order: `undo-tool-2-1-sendEmail`, then `undo-tool-2-0-refundPayment`.
* **Timeout.** Start with the `approvalTimeoutSeconds` event shown earlier and send no answer. After a minute the status is `SUCCEEDED` with the message `Refund was not approved. Nothing changed.`
* **Duplicate start.** Run the start command again with the same name and payload. Lambda does not start a second run.

In the Lambda console, the **Durable executions** tab of the function shows each run and its steps.

## Cleanup

1. Stop or answer any waiting run first, because deleting a durable function waits for its running executions. To stop a run, use `aws lambda stop-durable-execution --durable-execution-arn "$ARN"`. Then delete the stack:
    ```bash
    npx cdk destroy
    ```
1. Confirm that the stack is deleted:
    ```bash
    aws cloudformation list-stacks --stack-status-filter DELETE_COMPLETE
    ```
----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
