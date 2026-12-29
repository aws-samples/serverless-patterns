# Per-run agent tool sandbox on AWS Lambda MicroVMs

This pattern runs each agent tool call in its own AWS Lambda MicroVM. Each run gets a time limit and credentials that can only write that run's audit events. Each run also gets a network that reaches only the domains you allow, a cancel endpoint, and an audit event for each side effect. It is written in TypeScript and deployed with the AWS Cloud Development Kit (AWS CDK).

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/lambda-microvms-agent-tool-sandbox-typescript-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage. Please see the [AWS Pricing page](https://aws.amazon.com/pricing/?trk=37863b44-0fe3-41d9-aa9e-b9f93682a646&sc_channel=el) for details. You are responsible for any AWS costs incurred. This pattern creates a NAT gateway, which bills for every hour it runs. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://aws.amazon.com/resources/create-account/?trk=37863b44-0fe3-41d9-aa9e-b9f93682a646&sc_channel=el) if you do not already have one, and log in. The identity you log in with needs permission to create the resources in this pattern.
* [AWS CLI v2](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html?trk=37863b44-0fe3-41d9-aa9e-b9f93682a646&sc_channel=el) installed and configured.
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git).
* [Node.js](https://nodejs.org/en/download/) and npm.
* The account and Region [bootstrapped](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html?trk=37863b44-0fe3-41d9-aa9e-b9f93682a646&sc_channel=el) for the AWS CDK, in a Region where [Lambda MicroVMs](https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvms.html?trk=37863b44-0fe3-41d9-aa9e-b9f93682a646&sc_channel=el) are available.
* [curl](https://curl.se/) 7.75 or later, for the `--aws-sigv4` option, and bash or zsh.

## Deployment Instructions

1. Clone the GitHub repository:

    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    ```

1. Change directory to the pattern directory:

    ```bash
    cd serverless-patterns/lambda-microvms-agent-tool-sandbox/typescript/cdk
    ```

1. Install the dependencies and run the unit tests. The tests need no AWS account:

    ```bash
    npm install
    npm test
    ```

1. Deploy the stack. Lambda builds the MicroVM image during the deploy, which takes several minutes. To change the domains the tools can reach, add `--parameters AllowedDomains=example.com,*.example.com`:

    ```bash
    npx cdk deploy
    ```

1. Note the `RunsUrl` and `AuditTableName` outputs.

## How it works

The function URL takes only requests signed with Signature Version 4 (SigV4). A `POST /runs` call makes the AWS Lambda function in `src/orchestrator.ts` do these steps:

1. Store the run in the `Runs` table with a conditional write. A repeat call with the same `runId` returns the stored run and starts nothing.
1. Get credentials for this run from AWS Security Token Service (AWS STS). A session policy limits them to `dynamodb:PutItem` on the audit table, for items whose partition key is this run's ID. They work only through the DynamoDB gateway endpoint. They cannot read the table, write another run's events, or call any other service. STS issues them for 15 minutes, the shortest duration it allows.
1. Start one MicroVM. `maximumDurationInSeconds` is the run's time limit, and Lambda ends the MicroVM at that limit. The client token is a hash of the image, the network settings and the run ID, so a retry cannot start a second MicroVM.
1. Send the tool call and the credentials to the tool server in the MicroVM over HTTPS, with an auth token for port 8080 only. The credentials are never stored.

The tool server in `src/vm` answers `202` and runs the tool. The sample tool, `http_get`, fetches an HTTPS URL. The server writes an `attempt` audit event before the call, an `ok` or `error` event after it, and a final result event. A call that dies midway still leaves its `attempt` event. A connection error (timeout, reset or refused) is retried up to twice, and each try writes its own `attempt` and `error` events. A DNS failure or an HTTP error status is not retried.

`GET /runs/{runId}` returns the state, the result, and the audit events. When the result event exists, it marks the run `FINISHED` or `FAILED` and stops the MicroVM. A run with no result after its deadline is marked `FAILED`. `POST /runs/{runId}/cancel` marks a starting or running run `CANCELLED` and stops its MicroVM. A run cancelled while its MicroVM starts never gets the tool call.

The MicroVM sends traffic through a network connector in a private subnet. A security group allows only HTTPS out, and DNS to the VPC resolver. Amazon Route 53 Resolver DNS Firewall answers only for the allowed domains and the audit table endpoint. Any other name gets no answer. An Amazon DynamoDB gateway endpoint on the private subnet allows only `dynamodb:PutItem` on the audit table. Its policy names any principal, but AWS Identity and Access Management (IAM) still checks the caller.

Keep these limits in mind:

* DNS Firewall controls name lookups. The function refuses a URL with an IP address, because it skips DNS. The security group still allows HTTPS to any address, so a tool you add can connect to an IP address directly. That includes DynamoDB in another Region, which the gateway endpoint does not cover. To block direct IP connections, use AWS Network Firewall with resolved IP validation, or an egress proxy.
* The audit events are items in an Amazon DynamoDB table, and a run's credentials can overwrite that run's events. For tamper evidence, copy them to storage the credentials cannot reach.

To orchestrate multi-step work that runs for a long time in MicroVMs, see the developer preview of [orchestrating Lambda MicroVMs with Lambda durable functions](https://aws.amazon.com/about-aws/whats-new/2026/11/lambda-durable-microvm/?trk=37863b44-0fe3-41d9-aa9e-b9f93682a646&sc_channel=el). Do not use preview features for production workloads.

## Testing

1. Load temporary credentials and define a function that signs each request with them. If your credentials are not temporary, remove the `x-amz-security-token` header:

    ```bash
    REGION=${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region)}}
    eval "$(aws configure export-credentials --format env)"
    sigv4() { curl -s --aws-sigv4 "aws:amz:${REGION}:lambda" --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" -H "x-amz-security-token: $AWS_SESSION_TOKEN" "$@"; echo; }
    ```

1. Start a run:

    ```bash
    sigv4 -X POST <RunsUrl> -H 'content-type: application/json' -d '{"runId":"demo-1","tool":"http_get","args":{"url":"https://example.com"}}'
    ```

    The response has `"state":"RUNNING"`.

1. Read the run. After a few seconds, the state is `FINISHED`, the result is `status 200`, and the audit list has an `attempt` and an `ok` event:

    ```bash
    sigv4 <RunsUrl>/demo-1
    ```

1. Start a run for a domain that is not allowed:

    ```bash
    sigv4 -X POST <RunsUrl> -H 'content-type: application/json' -d '{"runId":"demo-2","tool":"http_get","args":{"url":"https://example.org"}}'
    ```

1. After a few seconds, read the run. It ends `FAILED`, because the name gets no DNS answer:

    ```bash
    sigv4 <RunsUrl>/demo-2
    ```

1. Start a run and cancel it. The state is `CANCELLED`:

    ```bash
    sigv4 -X POST <RunsUrl> -H 'content-type: application/json' -d '{"runId":"demo-3","tool":"http_get","args":{"url":"https://example.com"}}'
    sigv4 -X POST <RunsUrl>/demo-3/cancel
    ```

1. Send a request without a signature. The function URL answers `403`:

    ```bash
    curl -s -o /dev/null -w '%{http_code}\n' -X POST <RunsUrl>
    ```

## Cleanup

1. Delete the stack:

    ```bash
    npx cdk destroy
    ```

1. Confirm the stack has been deleted:

    ```bash
    aws cloudformation list-stacks --query "StackSummaries[?contains(StackName,'LambdaMicrovmsToolSandbox')].StackStatus"
    ```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
