# Amazon Cognito managed client secret in AWS Secrets Manager for machine-to-machine API calls

This pattern gives an Amazon Cognito machine-to-machine app client a client secret that Amazon Cognito keeps in AWS Secrets Manager as a managed secret, and rotates every 7 days by default. An AWS Lambda caller reads the secret at runtime, requests an OAuth 2.0 client credentials token and calls an Amazon API Gateway HTTP API protected by a JWT authorizer. Amazon Cognito stops accepting the older secret during the next rotation, so the caller caches the secret with its version and, when the token endpoint refuses the secret, reads the secret again and retries once. The patterns `cognito-m2m-oauth-apigw` and `cognito-apigateway-lambda` have a person copy the client secret out of the console; here Amazon Cognito publishes and rotates the secret in AWS Secrets Manager, and the caller reads it at runtime and keeps working across rotations.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/cognito-m2m-managed-secret-apigw-lambda-typescript-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [Node.js](https://nodejs.org/en/download/) and npm installed
* [AWS Cloud Development Kit](https://docs.aws.amazon.com/cdk/v2/guide/getting-started.html) (AWS CDK), and the target account and Region [bootstrapped](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) (`npx cdk bootstrap` once per account and Region)
* `curl` and `jq` for the Testing section

## Supported Regions

The stack has no Region-specific values and deploys to the Region of your AWS CLI profile. It needs a Region where Amazon Cognito offers [managed client secrets](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-client-apps.html), which the documentation does not restrict to particular Regions. The pattern was deployed and tested in us-west-2 and eu-central-1.

## How it works

1. The stack creates an Amazon Cognito user pool, a resource server `orders` with the scope `read`, a domain for the token endpoint, and an app client with a generated client secret and the client credentials flow. The domain prefix is built from the stack GUID, because a prefix must be unique in the Region.
2. The app client sets `PublishSecretsInAWSSecretsManager` to `true`. Amazon Cognito then creates the secret in AWS Secrets Manager, with the JSON keys `userPoolId`, `userPoolClientId` and `clientSecretValue`, and starts the first rotation right away. The stack reads the secret ARN from the `ClientSecretArn` attribute of the app client. `aws-cdk-lib` has no property for this setting on the L1 construct yet, so the stack sets it with `addPropertyOverride`.
3. An Amazon API Gateway HTTP API has the route `GET /orders` with a JWT authorizer for the user pool and the required scope `orders/read`. The audience is the app client ID, which the authorizer matches against the `client_id` claim of a client credentials token. A small AWS Lambda function behind the route returns two sample orders and the `client_id` and `scope` claims of the token.
4. The caller function (AWS Lambda) has `secretsmanager:GetSecretValue` on that one secret ARN, besides the basic permissions to write its logs. It reads the secret, keeps it in a module-level cache with its `VersionId` for `SECRET_CACHE_TTL_SECONDS` (3600), sends a client credentials request to the token endpoint with HTTP Basic authentication and calls the API with the access token.
5. Each rotation adds a new secret, and the previous one works until the next rotation, during which Amazon Cognito stops accepting it. If the token endpoint cannot verify the secret, the caller drops its cache, reads the secret again and retries once, as the [documentation](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-client-apps.html) recommends. The documentation names no error code; the caller treats an HTTP 400 response with the error `invalid_client` as that signal, and the [Testing](#testing) section shows what the token endpoint answers for a wrong secret. The response of the caller shows `statusCode`, `secretVersionId`, `retried` and `apiStatus`; its log line holds `secretVersionId`, `retried` and `tokenStatus`, never the secret or the token.

## Important Notes

* **Service-linked role:** when you turn on managed secrets, Amazon Cognito creates the service-linked role `AWSServiceRoleForAmazonCognitoIdp` in your account if it does not exist yet. The first deployment in an account therefore creates that role, and the identity that deploys may need permission to create it (`iam:CreateServiceLinkedRole`). `cdk destroy` does not remove the role.
* **Deleting the secret:** according to the documentation, deleting the app client, or removing `PublishSecretsInAWSSecretsManager` from it, deletes the secret at once, with no recovery window. `AddUserPoolClientSecret` and `DeleteUserPoolClientSecret` fail for a managed client.
* **Synth warnings:** the AWS CloudFormation schema bundled with `aws-cdk-lib` does not know the property and the attribute yet, so `cdk synth` and `cdk deploy` print warnings for `PublishSecretsInAWSSecretsManager` and `ClientSecretArn`. They come from the local validation only and do not stop the deployment. When `aws-cdk-lib` adds the property, replace the override with it.
* **Cache and cold starts:** the cache lives as long as the execution environment. A new execution environment reads the current secret, so `retried` stays `false` there; the retry matters for an environment that cached a version that has since been deleted. If no line of step 6 in the Testing section shows `retried` true, the execution environment was replaced during the loop.
* **When the old secret stops working:** the first rotation starts when the app client is created and takes a few minutes, and `rotate-secret` is rejected until it has finished. In the tests, Amazon Cognito stopped accepting the oldest secret within about two and a half minutes of the start of a second rotation, before that rotation had finished, so a caller cannot wait for the end of a rotation to refresh its copy.
* **Who can reach what:** the HTTP API URL is public, and `GET /orders` answers only requests with a valid access token for the `orders/read` scope. The Amazon Cognito token endpoint is public and needs the client secret. The caller has no endpoint and runs only when invoked. Any principal that may call `secretsmanager:GetSecretValue` on the secret can read the client secret; the stack grants that to the caller only. The secret uses the default `aws/secretsmanager` key, so the caller needs no AWS KMS permission.
* **Cost:** AWS Secrets Manager charges for the managed secret and its rotation at the standard rates ([pricing](https://aws.amazon.com/secrets-manager/pricing/)), and Amazon Cognito charges for machine-to-machine token requests ([pricing](https://aws.amazon.com/cognito/pricing/)). The caller requests a new token on every invocation to keep the secret check visible; a production caller caches the token until shortly before it expires. Delete the stack after the test.
* **Not covered:** a customer managed AWS KMS key for the secret, a custom rotation schedule, multiple app clients and retries for token endpoint errors other than `invalid_client`.

## Deployment Instructions

1. Clone the repository:
    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    cd serverless-patterns/cognito-m2m-managed-secret-apigw-lambda/typescript/cdk
    ```
2. Install the dependencies:
    ```bash
    npm install
    ```
3. Deploy the stack to the Region of your AWS CLI profile:
    ```bash
    npx cdk deploy
    ```
4. Note the outputs: `CallerFunctionName`, `CallerLogGroup`, `ClientSecretArn`, `ApiUrl`, `TokenEndpoint` and `ClientId`. The Testing section reads them again.

## Testing

All commands assume the stack name `CognitoM2mManagedSecretStack` and the Region of the deployment, which your AWS CLI configuration or `AWS_REGION` must select. In a new shell, run step 1 first, because later steps use its variables and function.

1. Read the outputs and define a helper that invokes the caller and prints the fields that matter:
    ```bash
    out() { aws cloudformation describe-stacks --stack-name CognitoM2mManagedSecretStack --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
    CALLER=$(out CallerFunctionName); SECRET_ARN=$(out ClientSecretArn); API_URL=$(out ApiUrl)
    TOKEN_URL=$(out TokenEndpoint); CLIENT_ID=$(out ClientId); LOG_GROUP=$(out CallerLogGroup)
    RESULT=$(mktemp)
    call() { aws lambda invoke --function-name "$CALLER" "$RESULT" >/dev/null && jq -c '{statusCode, secretVersionId, retried, apiStatus}' "$RESULT"; }
    ```
2. Invoke the caller. Expected: `statusCode` 200, `apiStatus` 200, `retried` false and a `secretVersionId` that this guide calls version A. The body of the API response (`jq .body "$RESULT"`) holds your `ClientId` as `caller.clientId` and the scope `orders/read`:
    ```bash
    call
    jq .body "$RESULT"
    ```
3. Look at the managed secret without reading its value. Expected: `RotationEnabled` true, a rotation rule of 7 days by default and a version list that holds A. The first rotation starts when the app client is created, so you may already see a second version in a pending state:
    ```bash
    aws secretsmanager describe-secret --secret-id "$SECRET_ARN" --query '{OwningService: OwningService, RotationEnabled: RotationEnabled, RotationRules: RotationRules, LastRotatedDate: LastRotatedDate}'
    aws secretsmanager list-secret-version-ids --secret-id "$SECRET_ARN" --include-deprecated --query 'Versions[].[VersionId,VersionStages]' --output json
    ```
4. Wait for the first rotation to finish (the loop checks every 15 seconds for up to 10 minutes and stops when `LastRotatedDate` is set; if it prints `None`, run it again), then list the versions again. Expected: a new version with the stage `AWSCURRENT` (it may also keep an `AWSPENDING` label) and version A with `AWSPREVIOUS`:
    ```bash
    for i in $(seq 1 40); do R=$(aws secretsmanager describe-secret --secret-id "$SECRET_ARN" --query LastRotatedDate --output text); [ "$R" != None ] && break; sleep 15; done; echo "LastRotatedDate: $R"
    aws secretsmanager list-secret-version-ids --secret-id "$SECRET_ARN" --include-deprecated --query 'Versions[].[VersionId,VersionStages]' --output json
    ```
5. Invoke the caller again. Expected: still `statusCode` 200, `retried` false and version A, because the caller uses its cached copy and the previous secret still works:
    ```bash
    call
    ```
6. Start a second rotation and keep invoking the caller every 30 seconds for about 6 minutes. During a second rotation Amazon Cognito stops accepting version A, which the caller still holds. `rotate-secret` needs no further options and prints the ARN, the name and a new version ID. Expected: first lines with version A and `retried` false, then one line with `statusCode` 200, `retried` true and a new `secretVersionId` (in the tests this came within about two and a half minutes of `rotate-secret`, before the rotation had finished), then lines with the new version and `retried` false. If `rotate-secret` is rejected because a rotation is still pending, wait a minute and run it again:
    ```bash
    aws secretsmanager rotate-secret --secret-id "$SECRET_ARN"
    for i in $(seq 1 12); do date +%T; call; sleep 30; done
    ```
7. When the loop has ended, the second rotation should have finished (it took 4 to 5 minutes in the test). List the versions again. Expected: the newest version with `AWSCURRENT` (it may also keep an `AWSPENDING` label), the version that the caller switched to with `AWSPREVIOUS`, and version A without a stage or no longer listed. Secrets Manager may still list A without a stage after Amazon Cognito has stopped accepting it, so the answer of the token endpoint (step 8) is what counts:
    ```bash
    aws secretsmanager list-secret-version-ids --secret-id "$SECRET_ARN" --include-deprecated --query 'Versions[].[VersionId,VersionStages]' --output json
    ```
8. Show what the retry keys on, and the negative case. A request to the API without a token is refused (expected: `401`). A token request with a wrong client secret is refused by Amazon Cognito. The documentation does not name the answer; in the test it was `HTTP 400` with `{"error":"invalid_client","error_description":"invalid_client_secret"}`, which is what the caller keys on:
    ```bash
    curl -s -o /dev/null -w '%{http_code}\n' "$API_URL/orders"
    curl -s -w '\nHTTP %{http_code}\n' -u "$CLIENT_ID:not-the-secret" -d grant_type=client_credentials -d scope=orders/read "$TOKEN_URL"
    ```

If a call fails unexpectedly, read the caller log group with `aws logs tail "$LOG_GROUP" --since 30m`.

## Cleanup

Run these commands in the shell of the Testing section, because steps 3 and 4 use its variables.

1. Delete the stack:
    ```bash
    npx cdk destroy
    ```
2. Confirm the stack has been deleted. The output shows `DELETE_COMPLETE`:
    ```bash
    aws cloudformation list-stacks --query "StackSummaries[?StackName=='CognitoM2mManagedSecretStack'].StackStatus"
    ```
3. Remove the temporary file of the Testing section:
    ```bash
    rm -f "$RESULT"
    ```
4. Confirm that the managed secret is gone. Amazon Cognito deletes it with the app client, with no recovery window. Expected: a `ResourceNotFoundException`:
    ```bash
    aws secretsmanager describe-secret --secret-id "$SECRET_ARN"
    ```

All resources use removal policies that delete them and none has deletion protection, so `cdk destroy` removes the user pool, domain, app client, managed secret, HTTP API, both functions and their log groups. The zipped function code stays in the CDK bootstrap bucket, and the service-linked role that Amazon Cognito created stays in the account.

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
