# Amazon Bedrock AgentCore Gateway with AWS Lambda tools (Terraform)

This pattern deploys an Amazon Bedrock AgentCore Gateway that exposes an AWS Lambda function as MCP (Model Context Protocol) tools. Any MCP-compatible client can discover and invoke the tools through the gateway's MCP endpoint.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/agentcore-gateway-lambda-nodejs-terraform

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) version 2 installed and configured. The test commands use `aws configure export-credentials`, which version 1 does not have
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [Terraform](https://developer.hashicorp.com/terraform/install) 1.6 or later
* [curl](https://curl.se/download.html) 8.3 or later (for testing). Earlier versions do not sign the `x-amz-security-token` header correctly

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    ```
1. Change directory to the pattern directory:
    ```bash
    cd serverless-patterns/agentcore-gateway-lambda/nodejs/terraform
    ```
1. Initialize Terraform:
    ```bash
    terraform init
    ```
1. Deploy the pattern. Replace `us-east-1` with your Region if you want to deploy elsewhere:
    ```bash
    terraform apply -var "aws_region=us-east-1"
    ```
    Enter `yes` when Terraform asks you to confirm.
1. Note the outputs. The test commands read `gateway_url`, and `gateway_id` is part of the gateway ARN.

## How it works

1. The gateway uses the MCP protocol and IAM authentication.
1. The Lambda function is registered as the gateway target `city-tools`, with inline definitions for two tools: `get_weather` and `get_time`. The function generates the weather values at random.
1. MCP clients send `tools/list` to discover the tools and `tools/call` to invoke them.
1. The gateway assumes an IAM role that can invoke only this function. The trust policy limits the role to gateways in your account and Region with this gateway's name. The ARN in the policy ends in a wildcard because AWS appends a generated ID to the name when it creates the gateway.
1. The gateway passes the tool arguments as the event and the tool name (`<target name>___<tool name>`, for example `city-tools___get_time`) in `context.clientContext.custom.bedrockAgentCoreToolName`. The function branches on the tool name and returns an MCP `content` item with the result as JSON text.

## Testing

Requests must be signed with SigV4, and the calling identity needs the `bedrock-agentcore:InvokeGateway` permission on the gateway ARN, `arn:aws:bedrock-agentcore:<your-region>:<account-id>:gateway/<gateway_id>`. See [IAM-based inbound authorization](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-inbound-auth.html#gateway-inbound-auth-iam).

1. From the pattern directory, store the Region and the gateway URL in shell variables. Replace `us-east-1` with the Region you deployed to:
    ```bash
    GATEWAY_REGION=us-east-1
    GATEWAY_URL=$(terraform output -raw gateway_url)
    ```
1. Define a function that signs and sends a request. It runs in a subshell, so your AWS credentials do not stay in the environment:
    ```bash
    call_gateway() (
      eval "$(aws configure export-credentials --format env)"
      curl -s "$GATEWAY_URL" \
        --aws-sigv4 "aws:amz:${GATEWAY_REGION}:bedrock-agentcore" \
        --user "${AWS_ACCESS_KEY_ID}:${AWS_SECRET_ACCESS_KEY}" \
        -H "x-amz-security-token: ${AWS_SESSION_TOKEN}" \
        -H "Content-Type: application/json" \
        -d "$1"
    )
    ```
1. List the tools. The response contains `city-tools___get_weather` and `city-tools___get_time`:
    ```bash
    call_gateway '{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}'
    ```
1. Call `get_weather`. The `text` value in the result holds the city, temperature, condition and humidity:
    ```bash
    call_gateway '{"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "city-tools___get_weather", "arguments": {"city": "Tokyo"}}}'
    ```
1. Call `get_time`. The `text` value holds only the city and the UTC time:
    ```bash
    call_gateway '{"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "city-tools___get_time", "arguments": {"city": "Tokyo"}}}'
    ```

## Cleanup

1. Delete the resources. Use the same Region you deployed to:
    ```bash
    terraform destroy -var "aws_region=us-east-1"
    ```
    Enter `yes` when Terraform asks you to confirm.
1. Confirm that the resources have been deleted. The command prints nothing:
    ```bash
    terraform state list
    ```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
