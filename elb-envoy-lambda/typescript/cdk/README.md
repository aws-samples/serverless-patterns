# Elastic Load Balancing for Envoy to AWS Lambda through a Lambda interface VPC endpoint

This pattern deploys an internal Elastic Load Balancing for Envoy (ELB for Envoy) proxy that routes `/orders` and `/inventory` to two AWS Lambda functions with Envoy's `aws_lambda` HTTP filter. Envoy signs each Lambda `Invoke` call with the credentials of the proxy's AWS Identity and Access Management (IAM) role, so the role's identity policy decides which functions the proxy can call. The functions have no resource-based policy and there is no target group, unlike the Application Load Balancer pattern [alb-lambda](https://github.com/aws-samples/serverless-patterns/tree/main/alb-lambda/typescript/cdk). The proxy sits in isolated subnets and reaches Lambda through a Lambda interface VPC endpoint with private DNS, so the VPC has no internet gateway and no NAT gateway.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/elb-envoy-lambda-typescript-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources. Creating the proxy needs `iam:PassRole` on the proxy role, and the AWS CloudFormation resource handler for the proxy also lists `iam:CreateServiceLinkedRole`. Testing step 4 needs `iam:PutRolePolicy` and `iam:DeleteRolePolicy` on the proxy role.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git) installed
* [Node.js](https://nodejs.org/en/download/) and npm installed. `npm install` installs the AWS CDK CLI that the `npx cdk` commands use
* The target account and Region [bootstrapped](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) for the AWS CDK (`npx cdk bootstrap` once per account and Region)

## Supported Regions

ELB for Envoy is available at general availability in 14 Regions, per the [What's New post](https://aws.amazon.com/about-aws/whats-new/2026/11/elastic-load-balancing-for-envoy-generally-available): US East (N. Virginia), US East (Ohio), US West (Oregon), Europe (Ireland), Europe (Frankfurt), Europe (Stockholm), Europe (Spain), Asia Pacific (Sydney), Asia Pacific (Hong Kong), Asia Pacific (Tokyo), Asia Pacific (Singapore), Asia Pacific (Mumbai), Asia Pacific (Malaysia) and Asia Pacific (Thailand). The stack has no hardcoded Region or account, and its ARNs use the partition, Region and account of the stack.

## How it works

1. A test client function runs in the isolated subnets and sends an HTTP `GET` to the proxy's DNS name. An internal proxy is reachable only from inside the VPC, so the test needs a client there: the function is only a test helper.
2. The proxy runs the Envoy bootstrap in `lib/elb-envoy-lambda-stack.ts`, which follows the [Invoke Lambda functions from a proxy](https://docs.aws.amazon.com/elasticloadbalancing/latest/elbproxy/invoke-lambda.html) guide. `/orders` uses the default function ARN of the `aws_lambda` filter, `/inventory` overrides it per route, and `/` returns `healthy` without invoking a function. The stack writes the function ARNs and the Region into the YAML and base64-encodes it into `ConfigurationFile`.
3. The `lambda_egress_gateway` cluster carries the filter metadata `com.amazonaws.lambda` `egress_gateway: true`, which the guide requires, and connects over TLS to `lambda.<region>.amazonaws.com`. Inside the VPC, the endpoint's private DNS resolves that name to the endpoint's private IP addresses.
4. Envoy signs the `Invoke` call with the proxy role. The role's policy allows `lambda:InvokeFunction` on the two function ARNs only. The configuration sets no `credentials`, as the guide requires.
5. With `payload_passthrough: false`, a function receives a JSON object with `raw_path`, `method`, `headers`, `query_string_parameters`, `body` and `is_base64_encoded`, and returns `statusCode`, `headers` and `body`, which Envoy turns into the HTTP response.

The stack defines the proxy with `CfnResource`, because aws-cdk-lib has no L1 construct for `AWS::ElasticLoadBalancingProxy::Proxy` yet. The proxy name is derived from the stack name and must be unique per account and Region.

## Important Notes

* **Exposure:** the proxy is internal (IPv4 `internal`, IPv6 `off`), and the VPC has no route to or from the internet. Its security group accepts TCP port 80 only from the test client's security group. The listener is plain HTTP with no caller authentication, so anything that runs with that security group can call both functions. For real traffic, add TLS (an AWS Certificate Manager (ACM) certificate through `AWS::ElasticLoadBalancingProxy::CertificateAssociation`) and caller authentication.
* **Cost:** the proxy runs on dedicated Amazon EC2 instances, per the What's New post, and bills for each hour or partial hour it runs, with or without traffic, plus Load Balancer Capacity Units (LCUs). The [Elastic Load Balancing pricing](https://aws.amazon.com/elasticloadbalancing/pricing/) examples use an hourly charge of $0.0275 and $0.01 per LCU-hour. The Lambda interface endpoint bills per Availability Zone per hour (two here) and per GB ([AWS PrivateLink pricing](https://aws.amazon.com/privatelink/pricing/)). Delete the stack when you are done.
* **Deploy and delete time:** in our us-west-2 tests the proxy resource took about 3 minutes to create, `npx cdk deploy` about 9 minutes and `npx cdk destroy` about 26 minutes, most of it waiting for Lambda to release the test client's network interfaces.
* **Envoy logs:** the [documentation](https://docs.aws.amazon.com/elasticloadbalancing/latest/elbproxy/how-proxies-work.html) names the log group `/aws/elb-proxy/<proxy name>`. The proxy role may create and write to that log group only. The stack does not create it, so Cleanup deletes it if it exists.

## Deployment Instructions

1. Clone the repository:
    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    cd serverless-patterns/elb-envoy-lambda/typescript/cdk
    ```
2. Install the dependencies:
    ```bash
    npm install
    ```
3. Bootstrap the AWS CDK once per account and Region, then deploy:
    ```bash
    npx cdk bootstrap
    npx cdk deploy
    ```
4. Note the outputs: the proxy name, ARN and DNS name, the proxy role name, the test client function name, the orders function name, the inventory function ARN and the three log group names. Testing reads them from the stack.

## Testing

Run the commands from the pattern directory, in the Region you deployed to.

1. Define the helpers. Run this block again in any new terminal. `call` invokes the test client with a path and prints what the proxy returned:
    ```bash
    out() { aws cloudformation describe-stacks --stack-name ElbEnvoyLambdaStack --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
    CLIENT=$(out TestClientFunctionName); PROXY_ROLE=$(out ProxyRoleName); INVENTORY_ARN=$(out InventoryFunctionArn)
    ORDERS_LOGS=$(out OrdersLogGroupName); INVENTORY_LOGS=$(out InventoryLogGroupName)
    call() { aws lambda invoke --function-name "$CLIENT" --cli-binary-format raw-in-base64-out --payload "{\"path\":\"$1\"}" /tmp/elb-envoy-response.json >/dev/null && cat /tmp/elb-envoy-response.json && echo; }
    ```
2. Call the three routes:
    ```bash
    call /
    call /orders
    call /inventory
    ```
    Expected: `/` returns status `200` with the body `healthy`, which Envoy answers itself. `/orders` and `/inventory` return status `200` with a JSON body whose `service` is `orders` or `inventory` and whose `path` is the request path. If a call fails or times out, read the test client's log with `aws logs tail "$(out TestClientLogGroupName)" --since 10m`.
3. Read the effect on the Lambda side. Each function logs the path that Envoy sent:
    ```bash
    aws logs tail "$ORDERS_LOGS" --since 10m
    aws logs tail "$INVENTORY_LOGS" --since 10m
    ```
    Expected: one line with `"raw_path":"/orders"` in the orders log and one with `"raw_path":"/inventory"` in the inventory log. The `/` call appears in neither, because it invokes no function. Log lines can take a few seconds to arrive.
4. Show that the proxy role's identity policy authorizes the calls. Add an explicit deny for the inventory function to the role, then call `/inventory` every 10 seconds until IAM applies the deny (at most 2 minutes), and call `/orders`:
    ```bash
    aws iam put-role-policy --role-name "$PROXY_ROLE" --policy-name deny-inventory \
      --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Deny\",\"Action\":\"lambda:InvokeFunction\",\"Resource\":\"$INVENTORY_ARN\"}]}"
    for i in 1 2 3 4 5 6 7 8 9 10 11 12; do sleep 10; r=$(call /inventory); case "$r" in *'"status":403'*) break;; esac; done; echo "$r"
    call /orders
    ```
    Expected: `/inventory` returns status `403` with `errorType` `AccessDeniedException` and a message that names the proxy role as the caller, because Envoy passes Lambda's error response through. `/orders` still returns `200`. IAM changes are eventually consistent: in our tests the first `403` came 3 to 63 seconds after the change, and for about 2 more minutes some calls still returned `200`.
5. Remove the deny and call `/inventory` every 10 seconds until it succeeds again (at most 2 minutes):
    ```bash
    aws iam delete-role-policy --role-name "$PROXY_ROLE" --policy-name deny-inventory
    for i in 1 2 3 4 5 6 7 8 9 10 11 12; do sleep 10; r=$(call /inventory); case "$r" in *'"status":200'*) break;; esac; done; echo "$r"
    ```
    Expected: status `200` from the inventory function. In our tests the first `200` came 2 to 31 seconds after the change, and for up to 3 minutes some calls still returned `403`, so wait 3 minutes before you run these steps again.

## Cleanup

1. Read the values that the next steps use, before the stack and its outputs are gone, and remove the deny policy from Testing step 4 if it is still there:
    ```bash
    out() { aws cloudformation describe-stacks --stack-name ElbEnvoyLambdaStack --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
    PROXY_NAME=$(out ProxyName); PROXY_ROLE=$(out ProxyRoleName)
    aws iam delete-role-policy --role-name "$PROXY_ROLE" --policy-name deny-inventory 2>/dev/null || true
    ```
2. Delete the stack. This deletes the proxy, the functions, their log groups and logs, the endpoint and the VPC. Deleting the VPC waits until Lambda has released the test client's network interfaces, which took about 26 minutes in our test:
    ```bash
    npx cdk destroy
    rm -f /tmp/elb-envoy-response.json
    ```
3. Delete the Envoy log group if it exists. The stack does not own it, and it may not have been created:
    ```bash
    ENVOY_LOGS=$(aws logs describe-log-groups --log-group-name-prefix "/aws/elb-proxy/$PROXY_NAME" --query "logGroups[?logGroupName=='/aws/elb-proxy/$PROXY_NAME'].logGroupName" --output text)
    if [ -n "$ENVOY_LOGS" ]; then aws logs delete-log-group --log-group-name "$ENVOY_LOGS"; else echo "No Envoy log group to delete"; fi
    ```
4. Confirm the stack has been deleted:
    ```bash
    aws cloudformation describe-stacks --stack-name ElbEnvoyLambdaStack
    ```
    Expected: an error that the stack does not exist. A service-linked role that the proxy creation may have created is not part of the stack and stays.

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
