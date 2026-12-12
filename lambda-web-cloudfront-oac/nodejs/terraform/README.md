# AWS Lambda Web Functions behind Amazon CloudFront with Origin Access Control (Terraform)

This example runs a Node.js HTTP server on AWS Lambda Web Functions. Amazon CloudFront signs requests to the regional endpoint using Origin Access Control (OAC). The Web Function authorizes requests from the configured distribution. An unsigned request to the Web Function URL returns HTTP 403.

## Requirements

- AWS credentials with permission to deploy the resources in this example.
- Terraform 1.10 or later and a Region that supports [AWS Lambda Web Functions](https://docs.aws.amazon.com/lambda/latest/dg/web-functions.html).
- Git, curl, jq, and OpenSSL for the commands below.

The distribution, Web Function, code storage, and logs can incur AWS charges.

## Deployment Instructions

1. Clone the repository and open the pattern folder.

   ```bash
   git clone https://github.com/aws-samples/serverless-patterns.git
   cd serverless-patterns/lambda-web-cloudfront-oac/nodejs/terraform
   ```

2. Set `AWS_REGION` to a supported Region and choose a unique name. Use the same values when testing and destroying the example.

   ```bash
   export TF_VAR_aws_region="${AWS_REGION:?Set AWS_REGION}"
   export TF_VAR_name="web-oac-$(openssl rand -hex 4)"
   ```

3. Initialize Terraform, review the plan, and apply it. The first apply waits for the CloudFront distribution to deploy.

   ```bash
   terraform init
   terraform plan
   terraform apply
   ```

## How it works

Terraform zips the local app and uploads it to a versioned Amazon S3 bucket. The Web Function revision uses that exact S3 object version. After a code update, Terraform creates a replacement revision and the regional endpoint follows the latest active revision.

CloudFront uses HTTPS to reach the endpoint. Its OAC signs requests with `always-amz-auth` and `sigv4`. The Web Function policy grants the CloudFront service principal `lambda:InvokeWebFunctionEndpoint` for the endpoint ARN and conditions the grant on the distribution ARN. The managed `AllViewerExceptHostHeader` origin request policy lets CloudFront send the endpoint's own hostname as `Host`.

The cache policy includes viewer `Authorization` and query strings in its cache key. This forwards the viewer header to the app. Both the minimum and default TTL are zero. The app opts into 60 seconds of caching for its public `/cached` response and sends `Cache-Control: no-store` for `/whoami`. The diagnostic route reports whether the viewer header arrived and keeps its value out of responses and logs. The route demonstrates forwarding a header and does not authenticate that header.

## Testing

Run the local tests from this folder. The tests use a mock AWS provider and require no AWS credentials or deployed resources.

```bash
terraform init
terraform test
```

After deploying the example, verify the endpoints and cache behavior.

1. Read both URLs. CloudFront access can briefly return HTTP 403 while the invoke policy takes effect.

   ```bash
   cloudfront_url=$(terraform output -raw cloudfront_url)
   origin_url=$(terraform output -raw origin_url)
   ```

2. Check that an unsigned request to the endpoint returns `403`.

   ```bash
   curl -sS -o /dev/null -w '%{http_code}\n' "$origin_url/whoami"
   ```

3. Verify that CloudFront serves the route and forwards a dummy viewer header. Both jq checks should print `true`.

   ```bash
   curl -fsS "$cloudfront_url/whoami" |
     jq -e '.viaCloudFront and (.authorizationHeaderPresent == false)'
   curl -fsS -H 'Authorization: Bearer example-token' "$cloudfront_url/whoami" |
     jq -e '.viaCloudFront and .authorizationHeaderPresent'
   ```

4. Repeat a fresh cache URL within 60 seconds from the same client. Look for `Miss from cloudfront` followed by `Hit from cloudfront` with the same `requestId`.

   ```bash
   cache_url="$cloudfront_url/cached?test=$(openssl rand -hex 4)"
   curl -fsSi "$cache_url"
   curl -fsSi "$cache_url"
   ```

## Cleanup

Run `terraform destroy` using the same credentials, Region, and name. CloudFront must disable the distribution and deploy that change before it can delete it. Wait for Terraform to finish. It also removes the OAC, cache policy, Web Function resources, execution role, log groups, and all object versions in the example's code bucket.

```bash
terraform destroy
terraform state list
```

After a successful destroy, `terraform state list` prints no resources.

----

Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
