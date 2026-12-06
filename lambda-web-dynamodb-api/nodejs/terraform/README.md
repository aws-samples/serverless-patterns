# Express API on AWS Lambda Web Functions with Amazon DynamoDB (Terraform)

Deploy an Express API as a Lambda Web Function with a regional HTTPS endpoint and an on-demand DynamoDB table. Lambda authenticates requests to the endpoint with IAM. This variant uses the Express app from the [SAM example](../sam/) by Jon Loinaz Anton.

## Requirements

- AWS credentials with permission to deploy the resources and to call `lambda:InvokeWebFunctionEndpoint` on the endpoint ARN.
- Terraform 1.10 or later and a Region that supports [AWS Lambda Web Functions](https://docs.aws.amazon.com/lambda/latest/dg/web-functions.html).
- Node.js 20 or later for the AWS SDK dependencies and npm to package the app. Git, AWS CLI v2, jq, OpenSSL, and curl with `--aws-sigv4` and `--json` for the commands below.

The Web Function, table, code bucket, and logs can incur AWS charges.

## Deployment Instructions

1. Clone the repository and install the app's production dependencies.

   ```bash
   git clone https://github.com/aws-samples/serverless-patterns.git
   cd serverless-patterns/lambda-web-dynamodb-api/nodejs/terraform
   npm ci --prefix src --omit=dev
   ```

2. Set `AWS_REGION` to a supported Region, then initialize and apply the configuration.

   ```bash
   export TF_VAR_aws_region="$AWS_REGION"
   export TF_VAR_name="web-ddb-$(openssl rand -hex 4)"
   terraform init
   terraform plan
   terraform apply
   ```

## How it works

Terraform creates a DynamoDB table keyed by `id` and passes its name to the Web Function as `TABLE_NAME`. The table uses DynamoDB's default encryption at rest. The execution role can get, put, update, and scan items in that table. It can write to the two CloudWatch log groups created by the example.

Terraform zips the app with its production dependencies and uploads it to a versioned S3 bucket. Each Web Function revision pins the uploaded object version. When you update the code or table configuration, the regional endpoint follows the latest active revision. Run `npm ci --prefix src --omit=dev` again if you change dependencies.

## Testing

1. Read the endpoint URL and ARN. An unsigned call should return `403`. The signed tests use the active AWS CLI profile, which needs `lambda:InvokeWebFunctionEndpoint` on the output ARN.

   ```bash
   url=$(terraform output -raw endpoint_url)
   terraform output -raw endpoint_arn
   curl -sS -o /dev/null -w '%{http_code}\n' "$url/health"
   ```

2. Define a helper that signs requests from the active AWS CLI profile. The credentials go to curl over stdin. The example uses HTTPS and signs with `UNSIGNED-PAYLOAD`, which Lambda accepts in the content hash header.

   ```bash
   signed_curl() {
     aws configure export-credentials --format process |
       jq -r '
         "user = " + ([.AccessKeyId, .SecretAccessKey] | join(":") | @json),
         (select(.SessionToken != null) | "header = " + ("X-Amz-Security-Token: " + .SessionToken | @json))
       ' |
       curl --config - --aws-sigv4 "aws:amz:${TF_VAR_aws_region}:lambda" \
         -H 'X-Amz-Content-Sha256: UNSIGNED-PAYLOAD' "$@"
   }
   ```

3. Create two items, read one, and update it. The two creates return `201`, and the read and update return `200`. Repeating a create with the same `id` returns `409`. Creating without a name returns `400`. Reading or updating a missing `id` returns `404`.

   ```bash
   first_id="item-$(openssl rand -hex 4)"
   second_id="item-$(openssl rand -hex 4)"
   signed_curl -isS "$url/items" --json "{\"id\":\"$first_id\",\"name\":\"First item\"}"
   signed_curl -isS "$url/items" --json "{\"id\":\"$second_id\",\"name\":\"Second item\"}"
   signed_curl -isS "$url/items/$first_id"
   signed_curl -isS -X PUT "$url/items/$first_id" --json '{"description":"updated"}'
   ```

4. Request one item per page. Use the first response's `lastKey` to fetch the next page. Reads and scans are eventually consistent, so retry if a new item is not visible yet.

   ```bash
   first_page=$(signed_curl -fsS "$url/items?limit=1")
   echo "$first_page" | jq .
   last_key=$(echo "$first_page" | jq -ce .lastKey)
   signed_curl -fsS -G "$url/items" --data-urlencode 'limit=1' --data-urlencode "lastKey=$last_key" | jq .
   ```

## Cleanup

Use the same credentials, Region, and name to destroy the example. This deletes the table and its data, the function, the log groups, and all deployment package versions in the code bucket. Keep the installed dependencies until Terraform finishes.

```bash
terraform destroy
terraform state list
```

The state list should be empty.

----

SPDX-License-Identifier: MIT-0
