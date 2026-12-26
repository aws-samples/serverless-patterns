# Amazon CloudFront Origin Access Control for an AWS Lambda function URL (Terraform)

Serve a Node.js function through Amazon CloudFront. The distribution is public. Origin Access Control (OAC) signs CloudFront's requests to the AWS Lambda function URL. An unsigned request sent straight to the function URL returns HTTP 403.

## Requirements

- AWS credentials with permission to manage CloudFront, Lambda, IAM roles and policies, and CloudWatch Logs.
- An AWS Region that supports [Lambda function URLs](https://docs.aws.amazon.com/lambda/latest/dg/urls-configuration.html).
- Terraform 1.7 or later, Git, curl, jq and OpenSSL.

CloudFront requests, Lambda invocations and logs can incur charges. Destroy the example when you finish testing.

## Deployment Instructions

1. Clone the repository and enter the example folder.

   ```bash
   git clone https://github.com/aws-samples/serverless-patterns.git
   cd serverless-patterns/cloudfront-oac-lambda-url/nodejs/terraform
   ```

2. Set `AWS_REGION` and choose a unique deployment name. Keep these values in the same shell through cleanup.

   ```bash
   export TF_VAR_aws_region="${AWS_REGION:?Set AWS_REGION}"
   export TF_VAR_name="url-oac-$(openssl rand -hex 4)"
   ```

3. Initialize Terraform, review the plan, then apply it. CloudFront deployment can take several minutes.

   ```bash
   terraform init
   terraform plan
   terraform apply
   ```

## How it works

CloudFront redirects HTTP viewers to HTTPS. It sends GET and HEAD requests to the function URL over HTTPS and signs them with Signature Version 4. The managed CachingDisabled policy lets each request reach the handler, which returns its Lambda request ID.

The function URL uses `AWS_IAM`. Both grants name the CloudFront service principal and use the distribution ARN as their source. The first grants `lambda:InvokeFunctionUrl` for IAM authentication. The second grants `lambda:InvokeFunction` only through the URL. Other IAM identities with their own invocation permissions can still make signed requests.

## Testing

1. Run the mock tests locally. They check the origin, signing, cache behavior, both grants and Region validation without creating AWS resources.

   ```bash
   terraform test
   ```

2. After deployment, request the same CloudFront URL twice. Both responses should contain the greeting and distinct request IDs.

   ```bash
   (
     set -e
     viewer=$(terraform output -raw cloudfront_url)
     first=$(curl -fsS "$viewer")
     second=$(curl -fsS "$viewer")
     jq -en --argjson a "$first" --argjson b "$second" '
       all([$a, $b][]; .message == "Hello from Lambda"
         and (.requestId | type == "string" and length > 0))
       and $a.requestId != $b.requestId'
   )
   ```

3. Send an unsigned request directly to the function URL. Expect HTTP 403.

   ```bash
   origin=$(terraform output -raw function_url)
   status=$(curl -sS -o /dev/null -w '%{http_code}' "$origin")
   test "$status" = 403
   ```

## Cleanup

Destroy the example. Terraform disables the distribution before deleting it, which can take several minutes. Check that the state list is empty.

```bash
terraform destroy
terraform state list
```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
