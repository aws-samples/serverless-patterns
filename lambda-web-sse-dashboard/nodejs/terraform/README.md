# Server-sent events dashboard on AWS Lambda Web Functions (Terraform)

Deploy a Node.js HTTP server that streams live process metrics to a browser using server-sent events (SSE). This Terraform variant packages the server and browser dashboard from Jon Loinaz Anton's [SAM example](../sam/).

## Requirements

- Terraform 1.10 or later, Git, OpenSSL, and curl.
- AWS credentials that can deploy the resources in a Region that supports [AWS Lambda Web Functions](https://docs.aws.amazon.com/lambda/latest/dg/web-functions.html).
- Node.js if you want to run the dashboard locally.

The sample endpoint is public, including its CPU-work route. Use it for a disposable demo and destroy it when you finish. The Web Function, code storage, and logs can incur AWS charges.

## Deployment Instructions

1. Clone the repository and open the pattern folder.

   ```bash
   git clone https://github.com/aws-samples/serverless-patterns.git
   cd serverless-patterns/lambda-web-sse-dashboard/nodejs/terraform
   ```

2. Set `AWS_REGION` to a supported Region. Set a unique name, then initialize Terraform, review the plan, and apply it.

   ```bash
   export TF_VAR_aws_region="${AWS_REGION:?Set AWS_REGION}"
   export TF_VAR_name="web-sse-$(openssl rand -hex 4)"
   terraform init
   terraform plan
   terraform apply
   ```

## How it works

Terraform archives the Node.js server and its HTML dashboard, uploads the archive to a versioned Amazon S3 bucket, and pins that version to a Web Function revision. The bucket policy requires HTTPS for non-service principals. The regional endpoint follows the latest active revision. The HTTPS endpoint uses `ApplicationManaged` so the browser can connect with `EventSource`.

Open `/` to see the dashboard. Its `EventSource` connects to `/api/events`, which sends a metrics snapshot on connection and then about every two seconds. The app measures its own uptime, CPU time, memory, and active connections. The revision allows a request to stay open for up to 900 seconds, after which the browser can reconnect. [AWS streaming behavior](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-networking.html)

## Testing

Run the local Terraform tests from this folder. The tests use a mock AWS provider and require no AWS credentials or deployed resources.

```bash
terraform init
terraform test
```

After deploying the example, verify the live dashboard and stream.

1. Read the endpoint URL and open it in your browser. Check that the metrics update without refreshing the page.

   ```bash
   url=$(terraform output -raw endpoint_url)
   printf '%s\n' "$url"
   ```

2. Check incremental delivery from the terminal. The response has `Content-Type: text/event-stream`. Look for an initial `data:` frame followed by more frames arriving roughly two seconds apart on the same connection. The short curl timeout ends the test while the stream is still open.

   ```bash
   curl -iNsS --max-time 9 "$url/api/events"
   ```

3. Optionally run the app locally. Its browser dashboard is at `http://127.0.0.1:3000/`.

   ```bash
   AWS_LAMBDA_HTTP_ENDPOINT=127.0.0.1:3000 node src/index.js
   ```

## Cleanup

Use the same credentials and inputs to destroy the endpoint, function, log groups, role, and versioned code bucket.

```bash
terraform destroy
terraform state list
```

The state list should be empty.

----

Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
