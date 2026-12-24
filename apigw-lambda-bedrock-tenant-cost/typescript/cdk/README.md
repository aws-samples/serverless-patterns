# Per-tenant Amazon Bedrock usage and cost attribution with Amazon API Gateway and AWS Lambda

This pattern deploys an Amazon API Gateway REST API in front of an AWS Lambda function that answers prompts with Amazon Bedrock. Each tenant has an API key and its own tagged Amazon Bedrock application inference profile. The function maps the caller's API key to that tenant's profile and calls the Converse API with the profile ARN as the model ID, so Amazon CloudWatch reports Amazon Bedrock invocations and tokens per tenant, and the `tenant` tag on the profile can be used as a cost allocation tag. Without the per-tenant profile, Amazon Bedrock metrics are per model and one tenant's usage cannot be told from another's.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/apigw-lambda-bedrock-tenant-cost-typescript-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git) installed
* [Node.js](https://nodejs.org/en/download/) 22 or later (the `aws-cdk` command line tool that `npm install` pulls declares it as its minimum); check with `node --version`
* [AWS CDK v2](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html), with your account and Region bootstrapped (`AWS_REGION=us-west-2 npx cdk bootstrap`). The commands below use `npx cdk`, which runs the CDK CLI that this project installs, so no global install is needed.
* The Amazon Nova Lite inference profile in the Region you deploy to (the command uses us-west-2; see Supported Regions). This command should print `ACTIVE`:
    ```bash
    aws bedrock get-inference-profile --region us-west-2 --inference-profile-identifier us.amazon.nova-lite-v1:0 --query status --output text
    ```

## Supported Regions

The stack copies the `us.amazon.nova-lite-v1:0` cross-Region inference profile. The [Amazon Nova Lite model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-lite.html) lists us-east-1, us-east-2 and us-west-2 as source Regions whose US profile routes only to those same three Regions. It also lists us-west-1 as a source Region, but a request from there can also run in us-west-1, which this stack's IAM policy does not cover, so us-west-1 is left out. The stack allows only the three Regions and stops `cdk synth` in any other Region. The model and the Regions are constants at the top of `lib/apigw-lambda-bedrock-tenant-cost-stack.ts`.

## How it works

1. For each name in the `TENANTS` constant, the stack creates an Amazon Bedrock application inference profile that copies the system-defined profile `us.amazon.nova-lite-v1:0`, with the tag `tenant=<name>`. It also creates an API key and a usage plan (5 requests per second, burst 10, 500 requests per day).
2. A client sends `POST /chat` with a tenant's API key in the `x-api-key` header and a JSON body `{"prompt": "..."}`. API Gateway rejects a missing or unknown key and, for an `application/json` request, validates that `prompt` is a string of 1 to 1000 characters.
3. The function reads the API key ID that API Gateway puts in the request context and looks it up in a JSON map in its environment, which holds the tenant name and profile ARN (with many tenants, read the mapping from a table instead). An unknown key ID gets a 403. It then checks the prompt again, because API Gateway validates only `application/json` bodies, and returns 400 unless `prompt` is a string of 1 to 1000 characters.
4. The function calls the Converse API with the tenant's profile ARN as `modelId` and returns the tenant, the answer and the token counts.
5. Amazon Bedrock publishes the `Invocations`, `InputTokenCount` and `OutputTokenCount` metrics to the `AWS/Bedrock` CloudWatch namespace with the dimension `ModelId` set to the profile ID (the last part of the profile ARN). The stack's dashboard graphs them per tenant.

## Important Notes

* API keys identify and meter tenants; they do not authenticate users. Anyone who holds a key can call the API, which has a public endpoint. For production, add Amazon Cognito or a Lambda authorizer.
* To use the `tenant` tag in AWS Cost Explorer, activate it as a user-defined cost allocation tag in the AWS Billing and Cost Management console, a one-time account-level step that the stack does not do. A new tag can take up to 24 hours to appear for activation, and Cost Explorer shows an activated tag after its next data refresh, which can take up to 24 hours ([Activating user-defined cost allocation tags](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/activating-tags.html)).
* The API Gateway usage plan limits each tenant's request rate and count. It does not limit Amazon Bedrock tokens: a prompt is capped at 1000 characters and a reply at 200 tokens in the function.
* The `us.` profile can run a request in any of the three US Regions above. To keep requests in one Region, copy a foundation model ARN instead ([Create an application inference profile](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-create.html)) and adjust the IAM policy to match.
* The Amazon CloudWatch dashboard is billed per month once your account has more than three custom dashboards ([Amazon CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/)).

## Deployment Instructions

1. Clone the repository:
    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    cd serverless-patterns/apigw-lambda-bedrock-tenant-cost/typescript/cdk
    ```

2. Install dependencies and type-check:
    ```bash
    npm install
    npm run build
    ```

3. Deploy the stack. Use us-east-1, us-east-2 or us-west-2. Run `AWS_REGION=us-west-2 npx cdk bootstrap` first if the account and Region have never been used with the AWS CDK:
    ```bash
    AWS_REGION=us-west-2 npx cdk deploy
    ```

4. The deploy prints the stack outputs `ApiUrl`, `DashboardName`, `FunctionLogGroupName` and, for each tenant (`Acme`, `Globex`), `<Tenant>ApiKeyId` and `<Tenant>ProfileId`. The Testing commands read them again with `describe-stacks`.

## Testing

Start every new shell with this block. `REGION` must be the Region you deployed to. `START` is the time the stack was created, so the counts cover every call you make to this deployment:

```bash
REGION=us-west-2
STACK=ApigwLambdaBedrockTenantCostStack
START=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" --query 'Stacks[0].CreationTime' --output text)
out() { aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
key() { aws apigateway get-api-key --region "$REGION" --api-key "$(out "$1")" --include-value --query value --output text; }
API_URL=$(out ApiUrl); ACME_KEY=$(key AcmeApiKeyId); GLOBEX_KEY=$(key GlobexApiKeyId)
chat() { curl -s -X POST "${API_URL}chat" -H "x-api-key: $1" -H 'content-type: application/json' -d "$2"; echo; }
count() { aws cloudwatch get-metric-statistics --region "$REGION" --namespace AWS/Bedrock --metric-name "$2" \
  --dimensions Name=ModelId,Value="$(out "$1")" --start-time "$START" --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --period 3600 --statistics Sum --query 'sum(Datapoints[].Sum)' --output text; }
```

1. Call the API three times with the acme key and once with the globex key:
    ```bash
    for i in 1 2 3; do chat "$ACME_KEY" '{"prompt": "Say hello in five words."}'; done
    chat "$GLOBEX_KEY" '{"prompt": "Say hello in five words."}'
    ```
   Expected: four JSON responses. Each has `tenant` (`acme` three times, `globex` once), an `answer`, `inputTokens` and `outputTokens`. API Gateway can take a minute or so to accept a new API key: if the replies say `{"message":"Forbidden"}`, wait a minute and run this step again.

2. Wait a few minutes, then read the invocation count of each tenant's profile. CloudWatch usually shows the metrics within a few minutes of a call; run the command again if it prints `0` or a lower number:
    ```bash
    echo "acme: $(count AcmeProfileId Invocations)  globex: $(count GlobexProfileId Invocations)"
    ```
   Expected: `acme` 3 and `globex` 1 (the CLI may print `3.0` and `1.0`). The counts differ per tenant and add up to the calls you made. Read the token counts the same way with `InputTokenCount` and `OutputTokenCount` in place of `Invocations`.

3. Print the dashboard name with `out DashboardName`, then open that dashboard (CloudWatch console, Dashboards). Expected: one widget per tenant, with invocations on the left axis and input and output tokens on the right axis (5-minute sums). Points can take a few minutes to appear.

4. Negative cases. Expected: `403` for the first two and `400` for the third:
    ```bash
    curl -s -o /dev/null -w '%{http_code}\n' -X POST "${API_URL}chat" -H 'content-type: application/json' -d '{"prompt": "hi"}'
    curl -s -o /dev/null -w '%{http_code}\n' -X POST "${API_URL}chat" -H 'x-api-key: not-a-real-key' -H 'content-type: application/json' -d '{"prompt": "hi"}'
    curl -s -o /dev/null -w '%{http_code}\n' -X POST "${API_URL}chat" -H "x-api-key: $ACME_KEY" -H 'content-type: application/json' -d '{"prompt": ""}'
    ```

5. If a call fails, read the function logs:
    ```bash
    aws logs tail "$(out FunctionLogGroupName)" --region "$REGION" --since 30m
    ```

## Cleanup

1. Delete the stack, in the Region you deployed to (the commands use us-west-2). This deletes the API, the API keys and usage plans, the function and its log group, the dashboard and the application inference profiles:
    ```bash
    AWS_REGION=us-west-2 npx cdk destroy
    ```

2. Confirm the stack is gone. Expected: a `does not exist` error:
    ```bash
    aws cloudformation describe-stacks --region us-west-2 --stack-name ApigwLambdaBedrockTenantCostStack
    ```

The stack does not create anything outside itself. If you activated the `tenant` cost allocation tag, it stays active in your account until you deactivate it in the AWS Billing and Cost Management console.

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
