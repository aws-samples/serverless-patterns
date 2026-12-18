# Amazon API Gateway HTTP API with Amazon Cognito and AWS Lambda

This Terraform pattern exposes two routes on one HTTP API. Amazon Cognito issues the access token that API Gateway requires for the protected route.

## Requirements

* An AWS account with permissions to create and delete the pattern resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), configured with credentials and a Region.
* [Terraform](https://developer.hashicorp.com/terraform/install) 1.7 or later, Git, curl, and OpenSSL.

## Deployment Instructions

1. Clone this repository and open the pattern folder.

   ```bash
   git clone https://github.com/aws-samples/serverless-patterns.git
   cd serverless-patterns/apigw-http-api-cognito-lambda/nodejs/terraform
   ```

2. Choose a unique resource prefix and deploy. Keep the same prefix and AWS Region for cleanup.

   ```bash
   export TF_VAR_name_prefix="http-api-cognito-$(openssl rand -hex 4)"
   terraform init
   terraform plan
   terraform apply
   ```

## How it works

API Gateway invokes a separate Node.js Lambda function for each route. Anyone can call `GET /unprotected`. For `GET /protected`, the HTTP API JWT authorizer checks the user pool issuer and app client ID, then requires the `aws.cognito.signin.user.admin` scope present in access tokens from `InitiateAuth`. A Cognito ID token lacks the required scope and is rejected. Only administrators can create users in the sample pool. Lambda logs standard invocation records to Amazon CloudWatch Logs. The handlers return fixed responses and do not log request data.

## Testing

Run the local Terraform tests from this directory. They use a mock AWS provider and require no AWS credentials or deployed resources.

```bash
terraform init
terraform test
```

After deployment, run the following in Bash using the same AWS Region and credentials you used for deployment. It checks that the public route returns its greeting, the protected route returns HTTP 401 without a token and HTTP 403 with an ID token, and the protected route returns its greeting with a valid access token.

The commands create one disposable user and generate a password for the test. The user is removed when you destroy the pool.

```bash
(
  set -eu
  api_url=$(terraform output -raw api_url)
  pool_id=$(terraform output -raw user_pool_id)
  client_id=$(terraform output -raw client_id)

  test "$(curl -fsS "${api_url}/unprotected")" = "Hello Unprotected Space!"
  test "$(curl -sS -o /dev/null -w '%{http_code}' "${api_url}/protected")" = 401

  demo_user="demo-$(openssl rand -hex 6)"
  demo_password="Aa1!$(openssl rand -hex 16)"
  aws cognito-idp admin-create-user --user-pool-id "$pool_id" \
    --username "$demo_user" --message-action SUPPRESS >/dev/null
  aws cognito-idp admin-set-user-password --user-pool-id "$pool_id" \
    --username "$demo_user" --password "$demo_password" --permanent

  auth_tokens=$(aws cognito-idp initiate-auth --client-id "$client_id" \
    --auth-flow USER_PASSWORD_AUTH \
    --auth-parameters "USERNAME=${demo_user},PASSWORD=${demo_password}" \
    --query 'AuthenticationResult.[AccessToken,IdToken]' --output text)
  read -r access_token id_token <<< "$auth_tokens"

  test "$(printf 'Authorization: Bearer %s\n' "$id_token" |
    curl -sS -o /dev/null -w '%{http_code}' -H @- "${api_url}/protected")" = 403
  response=$(printf 'Authorization: Bearer %s\n' "$access_token" |
    curl -fsS -H @- "${api_url}/protected")
  test "$response" = "Hello Protected Space!"
  printf '%s\n' "Public and protected route checks passed."
)
```

## Cleanup

Run the following from the pattern directory. The user pool, its test user, and the other deployed resources are deleted.

```bash
terraform destroy
terraform state list
```

The state list should be empty.

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
