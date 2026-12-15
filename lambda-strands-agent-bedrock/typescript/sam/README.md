# AWS Lambda with Strands Agents SDK and Amazon Bedrock

This pattern deploys an AWS Lambda function that runs an agent built with the [Strands Agents SDK](https://strandsagents.com/) for TypeScript, with Amazon Bedrock as the model provider. The agent has two custom tools, written as TypeScript functions with Zod schemas, that the model calls on its own while it reasons.

Learn more about this pattern at Serverless Land Patterns: << Add the live URL here >>

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [AWS Serverless Application Model](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-install.html) (AWS SAM) installed
* [Node.js and npm](https://nodejs.org/en/download/) installed (the Strands Agents TypeScript SDK needs Node.js 22 or later)
* [Amazon Bedrock model access](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html) enabled for the model you deploy with, in your target Region

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ```
    git clone https://github.com/aws-samples/serverless-patterns
    ```
1. Change directory to the pattern directory:
    ```
    cd serverless-patterns/lambda-strands-agent-bedrock/typescript/sam
    ```
1. Install the dependencies:
    ```
    npm install
    ```
1. Build the function. This runs `sam build` through npm, so SAM finds the esbuild installed in the previous step and bundles the TypeScript code with it:
    ```
    npm run build
    ```
1. From the command line, use AWS SAM to deploy the AWS resources for the pattern as specified in the template.yaml file:
    ```
    sam deploy --guided
    ```
1. During the prompts:
    * Enter a stack name
    * Enter the desired AWS Region
    * Enter the `ModelId`. The default is a US cross-Region inference profile. Use the `eu.` or `apac.` prefix outside the US.
    * Allow SAM CLI to create IAM roles with the required permissions.

    Once you have run `sam deploy --guided` mode once and saved arguments to a configuration file (samconfig.toml), you can use `sam deploy` in future to use these defaults.

1. Note the outputs from the SAM deployment process. These contain the resource names and/or ARNs which are used for testing.

## How it works

1. A client invokes the AWS Lambda function with a JSON payload containing a `prompt` field.
1. The function creates a new Strands agent for that invocation. Creating the agent per invocation means conversation history never carries over between callers that share a warm execution environment.
1. The agent sends the prompt to Amazon Bedrock. When the model decides it needs a tool, the SDK runs the matching TypeScript function (`calculate` or `current_time`) and passes the result back to the model.
1. The agent returns the final answer to the caller.

The function's IAM role can only invoke models through the inference profile you set in `ModelId`, in the stack's Region. A condition on the `bedrock:InferenceProfileArn` key stops it from calling a foundation model directly. The agent picks up credentials from the execution role, so there are no keys in the code.

## Testing

Invoke the function with the sample event:

```bash
aws lambda invoke \
  --function-name $(aws cloudformation describe-stacks \
    --stack-name STACK_NAME \
    --query 'Stacks[0].Outputs[?OutputKey==`FunctionName`].OutputValue' \
    --output text) \
  --cli-binary-format raw-in-base64-out \
  --payload file://events/event.json \
  output.json

cat output.json
```

The agent calls the `calculate` tool twice to work out `25 * 47 = 1175` and `1175 + 13 = 1188`, calls `current_time` for the time, and returns both in its answer.

## Cleanup

1. Delete the stack
    ```bash
    sam delete
    ```
1. Confirm the stack has been deleted
    ```bash
    aws cloudformation list-stacks --query "StackSummaries[?contains(StackName,'STACK_NAME')].StackStatus"
    ```
----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
