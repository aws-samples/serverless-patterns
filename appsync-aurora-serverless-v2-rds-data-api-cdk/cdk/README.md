# AWS AppSync to Amazon Aurora Serverless v2 via the Amazon RDS Data API

This pattern deploys an AWS AppSync GraphQL API that reads and writes an Amazon Aurora Serverless v2 (PostgreSQL) database directly through the Amazon RDS Data API, with no AWS Lambda functions in the request path. AWS AppSync runs JavaScript (APPSYNC_JS) resolvers that issue parameterized SQL over the Amazon RDS Data API's HTTPS endpoint, so there is no VPC-attached compute layer to manage.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/appsync-aurora-serverless-v2-rds-data-api-cdk-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [Node.js 22 or later](https://nodejs.org/en/download/) installed (the AWS CDK CLI version in `package.json` requires it)
* [AWS Cloud Development Kit](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html) (AWS CDK) v2 installed
* An AWS account [bootstrapped for AWS CDK](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html)

## How it works

1. A client sends a GraphQL request with an API key to AWS AppSync. The schema has a `listTodos` query and a `createTodo` mutation.
2. A JavaScript (APPSYNC_JS) resolver checks the input, then builds a parameterized SQL statement. `listTodos` accepts a `limit` from 1 to 100 (default 20) and returns the newest todos first. `createTodo` rejects a blank title or a title longer than 200 characters.
3. AWS AppSync sends the statement to the Amazon Aurora Serverless v2 cluster through the Amazon RDS Data API, authenticating with the cluster's generated credential in AWS Secrets Manager. No AWS Lambda function or VPC-attached compute is involved.
4. The resolver maps the returned rows into the GraphQL response.

## Important Notes

* API key authorization is for demonstration only. For production APIs use Amazon Cognito user pools, OpenID Connect (OIDC) or AWS Identity and Access Management (IAM) authorization, and consider AWS WAF. See [Configuring authorization and authentication](https://docs.aws.amazon.com/appsync/latest/devguide/security-authz.html) and [Using AWS WAF to protect your AWS AppSync APIs](https://docs.aws.amazon.com/appsync/latest/devguide/WAF-Integration.html).
* The API key is valid for 30 days. The expiry is calculated when the stack is synthesized, so each `npx cdk deploy` writes a new expiry (30 days from that run) into the template. The `GraphQLApiKeyExpires` output shows the expiry.
* The Amazon RDS Data API ends a call that returns more than 1 MiB. The `limit` maximum and the title length keep a `listTodos` response under that. There is no pagination in this sample.

## Deployment Instructions

1. Clone the repository and change to the pattern directory:
    ```
    git clone https://github.com/aws-samples/serverless-patterns
    cd serverless-patterns/appsync-aurora-serverless-v2-rds-data-api-cdk/cdk
    ```
2. Install dependencies:
    ```
    npm install
    ```
3. Deploy the stack to your default AWS account and Region:
    ```
    npx cdk deploy
    ```
4. Note the outputs from the AWS CDK deployment process. They contain the GraphQL endpoint URL, the API key and its expiry, the API ID, and the Amazon Aurora Serverless v2 cluster and secret ARNs used for testing.

## Testing

The database starts empty, so the steps below create the table first. Run them in a bash or zsh shell.

1. Read the stack outputs into shell variables. Set `REGION` to the AWS Region you deployed to:
    ```
    REGION=us-west-2
    STACK=AppSyncAuroraServerlessStack
    get_output() { aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
    API_URL=$(get_output GraphQLApiUrl)
    API_KEY=$(get_output GraphQLApiKey)
    CLUSTER_ARN=$(get_output ClusterArn)
    SECRET_ARN=$(get_output ClusterSecretArn)
    ```

2. Create the `todos` table with the Amazon RDS Data API:

    ```
    aws rds-data execute-statement \
      --resource-arn "${CLUSTER_ARN}" \
      --secret-arn "${SECRET_ARN}" \
      --database appsyncdemo \
      --sql "CREATE TABLE IF NOT EXISTS todos (id SERIAL PRIMARY KEY, title TEXT NOT NULL, completed BOOLEAN NOT NULL DEFAULT false)" \
      --region "${REGION}"
    ```

3. Create a todo through the GraphQL API:

    ```
    curl -X POST "${API_URL}" \
      -H "Content-Type: application/json" \
      -H "x-api-key: ${API_KEY}" \
      -d '{"query":"mutation { createTodo(title: \"Try the RDS Data API\") { id title completed } }"}'
    ```

    Expected response (the `id` will vary):

    ```json
    {"data":{"createTodo":{"id":"1","title":"Try the RDS Data API","completed":false}}}
    ```

4. List todos to confirm the row round-tripped from Amazon Aurora Serverless v2:

    ```
    curl -X POST "${API_URL}" \
      -H "Content-Type: application/json" \
      -H "x-api-key: ${API_KEY}" \
      -d '{"query":"query { listTodos { id title completed } }"}'
    ```

    Expected response:

    ```json
    {"data":{"listTodos":[{"id":"1","title":"Try the RDS Data API","completed":false}]}}
    ```

5. Create a second todo, then list with `limit: 1`. Only the newest todo is returned:

    ```
    curl -X POST "${API_URL}" \
      -H "Content-Type: application/json" \
      -H "x-api-key: ${API_KEY}" \
      -d '{"query":"mutation { createTodo(title: \"Second todo\") { id title completed } }"}'
    curl -X POST "${API_URL}" \
      -H "Content-Type: application/json" \
      -H "x-api-key: ${API_KEY}" \
      -d '{"query":"query { listTodos(limit: 1) { id title completed } }"}'
    ```

6. Send input the resolvers reject: a `limit` above 100, a blank title and a title of 201 characters. Each response has an `errors` entry with `errorType` `ValidationError`:

    ```
    LONG_TITLE=$(printf 'a%.0s' $(seq 1 201))
    curl -X POST "${API_URL}" \
      -H "Content-Type: application/json" \
      -H "x-api-key: ${API_KEY}" \
      -d '{"query":"query { listTodos(limit: 101) { id } }"}'
    curl -X POST "${API_URL}" \
      -H "Content-Type: application/json" \
      -H "x-api-key: ${API_KEY}" \
      -d '{"query":"mutation { createTodo(title: \"   \") { id } }"}'
    curl -X POST "${API_URL}" \
      -H "Content-Type: application/json" \
      -H "x-api-key: ${API_KEY}" \
      -d '{"query":"mutation($t: String!) { createTodo(title: $t) { id } }","variables":{"t":"'"${LONG_TITLE}"'"}}'
    ```

## Cleanup

1. Delete the stack from the `cdk` directory:
    ```
    npx cdk destroy
    ```
2. Confirm the stack has been deleted. Use the same `REGION` as in Testing:
    ```
    aws cloudformation list-stacks --region "${REGION}" --query "StackSummaries[?contains(StackName,'AppSyncAuroraServerlessStack')].StackStatus"
    ```

Warning: `npx cdk destroy` removes the Amazon Aurora Serverless v2 cluster and all data it contains. The cluster is configured with `RemovalPolicy.DESTROY` for this sample so cleanup leaves nothing behind and stops incurring charges. Do not use this removal policy for production data.

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
