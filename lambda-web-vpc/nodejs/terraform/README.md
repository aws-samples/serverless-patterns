# AWS Lambda Web Function with private VPC egress (Terraform)

Connect a Lambda Web Function to private resources in an existing Amazon VPC. The sample Node.js HTTP server can probe a private HTTP target and report its response. This variant uses the app from Shekhar Shrinivasan's [SAM example](../sam/).

## Requirements

- Terraform 1.10 or later, Git, AWS CLI v2, jq, and curl with `--aws-sigv4`.
- AWS credentials that can create the example resources. To test the app, the caller also needs `lambda:InvokeWebFunctionEndpoint` on the endpoint ARN.
- A Region that supports Lambda Web Functions, a VPC with two private subnets in different Availability Zones, and an optional private HTTP target. Give the target an inbound rule that allows the connector security group on the target port. For DualStack, both subnets need IPv6 CIDRs.

The Web Function, connector, deployment bucket, and logs can incur AWS charges.

## Deployment Instructions

1. Clone the repository and open the pattern folder.

   ```bash
   git clone https://github.com/aws-samples/serverless-patterns.git
   cd serverless-patterns/lambda-web-vpc/nodejs/terraform
   ```

2. Set the inputs in `terraform.tfvars`. Use a unique `name` for each deployment. Omit `internal_target_url` to open the status page without probing a target. The example creates a security group for outbound traffic if you omit `vpc_security_group_id`. `network_protocol` defaults to `IPv4`. Set it to `DualStack` for IPv6-capable subnets.

   ```hcl
   aws_region            = "<supported-region>"
   name                  = "web-vpc-example"
   vpc_id                = "<vpc-id>"
   vpc_subnet_ids        = ["<private-subnet-id-1>", "<private-subnet-id-2>"]
   vpc_security_group_id = "<egress-security-group-id>"
   internal_target_url   = "http://<private-host>:<port>/"
   ```

3. Initialize Terraform, review the plan, and apply it.

   ```bash
   terraform init
   terraform plan
   terraform apply
   ```

## How it works

The network connector creates interfaces in the supplied subnets. The Web Function revision pins a connector version and sends outbound traffic through those interfaces. The connector operator role manages the network interfaces, and the function's execution role can write to the example's log groups. The app code is stored as a versioned object in Amazon S3. The bucket policy requires HTTPS for non-service principals.

The `HomeRegion` endpoint listens on a Lambda-managed HTTPS address reachable from the internet. `IamAuth` limits who can invoke it. The connector changes the function's outbound route. [AWS networking guidance](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-networking.html)

## Testing

Run the local Terraform tests from this folder. The tests use a mock AWS provider and require no AWS credentials or deployed resources.

```bash
terraform init
terraform test
```

After deploying the example, test the endpoint and private target.

1. Set `AWS_REGION` to the deployment Region and get the endpoint URL. An unsigned request should return `403`.

   ```bash
   : "${AWS_REGION:?Set AWS_REGION}"
   url=$(terraform output -raw endpoint_url)
   curl -sS -o /dev/null -w '%{http_code}\n' "$url/"
   ```

2. Sign a request with the active AWS CLI profile. The credentials go to curl over stdin. Lambda expects `X-Amz-Content-Sha256` with signed requests. This GET uses `UNSIGNED-PAYLOAD` as the header value.

   ```bash
   aws configure export-credentials --format process |
     jq -r '
       "user = " + ([.AccessKeyId, .SecretAccessKey] | join(":") | @json),
       (select(.SessionToken != null) | "header = " + ("X-Amz-Security-Token: " + .SessionToken | @json))
     ' |
     curl -fsS --config - --aws-sigv4 "aws:amz:${AWS_REGION:?Set AWS_REGION}:lambda" \
       -H 'X-Amz-Content-Sha256: UNSIGNED-PAYLOAD' "$url/" > response.html
   ```

3. Inspect `response.html`. With a configured target, look for its HTTP status and response snippet. The page shows `Not configured` without a target and reports the connection error if the target is unreachable. If a probe fails, check the target security group and the routes from both connector subnets.

## Cleanup

Use the same credentials and inputs to destroy the example. Terraform removes the endpoint, revisions, connector, roles, owned security group, log groups, and versioned code bucket. Lambda removes its connector network interfaces.

```bash
terraform destroy
terraform state list
```

The state list should be empty.

----

Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
