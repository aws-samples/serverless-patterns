# AWS Serverless Patterns Collection

This repo contains serverless patterns showing how to integrate services using infrastructure-as-code (IaC). You can use these patterns to help develop your own projects quickly.

- Learn more about these patterns at https://serverlessland.com/patterns.
- To learn more about submitting a pattern, read the [publishing guidelines page](https://github.com/aws-samples/serverless-patterns/blob/main/PUBLISHING.md).
- Patterns are moving into nested family folders, such as `sqs-lambda/python/sam`, over the coming weeks. Their Serverless Land links stay the same.

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Patterns by job

Find a pattern by the job you need done. Each list links to a few starting points. Every pattern shows the services and the infrastructure-as-code (IaC) framework in its folder name. Browse all patterns on Serverless Land at https://serverlessland.com/patterns.

A few examples for each job. Many patterns fit more than one.

### Background jobs

Queue the work, return a response right away, and process it later.

- [Amazon API Gateway HTTP API to Amazon SQS](apigw-sqs-lambda/nodejs/sam) (`apigw-sqs-lambda/nodejs/sam`)
- [Amazon API Gateway HTTP API to Amazon SQS to AWS Lambda](apigw-sqs-lambda/python/sam) (`apigw-sqs-lambda/python/sam`)
- [Amazon API Gateway to Amazon SQS to AWS Lambda to Amazon DynamoDB](apigw-sqs-lambda-ddb/python/cdk) (`apigw-sqs-lambda-ddb/python/cdk`)
- [Asynchronous message processing with AWS Lambda and IoT Core](apigw-sqs-lambda-iot/python/sam) (`apigw-sqs-lambda-iot/python/sam`)
- [Amazon API Gateway HTTP API to Amazon SQS to AWS Lambda](apigw-sqs-lambda/java/sam) (`apigw-sqs-lambda/java/sam`)
- [Amazon SQS to AWS Lambda with AWS Step Functions enrichment](eventbridge-pipes-sqs-lambda-sfn-enrichment/nodejs/sam) (`eventbridge-pipes-sqs-lambda-sfn-enrichment/nodejs/sam`)

### Webhooks

Receive callbacks from payment, source-control, and software as a service (SaaS) providers.

- [Stripe to Amazon EventBridge](eventbridge-webhooks/1-stripe) (`eventbridge-webhooks/1-stripe`)
- [GitHub to Amazon EventBridge](eventbridge-webhooks/2-github) (`eventbridge-webhooks/2-github`)
- [Twilio to Amazon EventBridge](eventbridge-webhooks/3-twilio) (`eventbridge-webhooks/3-twilio`)
- [Webhook Receiver with AWS Lambda durable functions - NodeJS](lambda-durable-webhook/nodejs/sam) (`lambda-durable-webhook/nodejs/sam`)
- [Webhook Receiver with AWS Lambda durable functions](lambda-durable-webhook/python/sam) (`lambda-durable-webhook/python/sam`)
- [Webhook ingestion on AWS Lambda Web Functions with Amazon DynamoDB](lambda-web-webhooks/nodejs/sam) (`lambda-web-webhooks/nodejs/sam`)
- [Shopify - Amazon EventBridge Webhook Integration to AWS Lambda](shopify-eventbridge-lambda/python/cdk) (`shopify-eventbridge-lambda/python/cdk`)

### Scheduled tasks

Run a function on a schedule, like a cron job.

- [Amazon EventBridge Scheduler to AWS Lambda every 5 minutes](eventbridge-schedule-to-lambda/typescript/sam) (`eventbridge-schedule-to-lambda/typescript/sam`)
- [Amazon EventBridge Schedule to AWS Lambda](eventbridge-schedule-to-lambda/python/terraform) (`eventbridge-schedule-to-lambda/python/terraform`)
- [Scheduled Amazon EventBridge rule for AWS Lambda](eventbridge-scheduled-lambda/python/sam) (`eventbridge-scheduled-lambda/python/sam`)
- [Amazon EventBridge Scheduler to AWS Lambda with Dual Dead Letter Queues](eventbridge-schedule-to-lambda-dlq/python/sam) (`eventbridge-schedule-to-lambda-dlq/python/sam`)
- [Amazon EventBridge Scheduler to AWS Lambda durable function](lambda-durable-eventbridge-cron/python/sam) (`lambda-durable-eventbridge-cron/python/sam`)

### Durable workflows

Coordinate long-running, multi-step work that waits, retries, and resumes with AWS Lambda durable functions.

- [Saga pattern with AWS Lambda durable functions in Node.js](lambda-durable-functions-saga/nodejs/sam) (`lambda-durable-functions-saga/nodejs/sam`)
- [AWS Lambda durable functions with human-in-the-Loop](lambda-durable-hitl/python/sam) (`lambda-durable-hitl/python/sam`)
- [AWS Lambda durable functions Human-in-the-Loop Approval Workflow](lambda-durable-human-approval/python/sam) (`lambda-durable-human-approval/python/sam`)
- [Function chaining with AWS Lambda durable functions](lambda-durable-function-chaining/python/sam) (`lambda-durable-function-chaining/python/sam`)
- [Event-Driven Data Pipeline with AWS Lambda Durable Functions](lambda-durable-esm-and-chaining/python/sam) (`lambda-durable-esm-and-chaining/python/sam`)

### File processing

React to uploads: transform, analyze, or move files in Amazon S3.

- [Upload file up to 5GB to Amazon S3 bucket using presigned URL](apigw-lambda-s3/java/sam) (`apigw-lambda-s3/java/sam`)
- [Amazon S3 to AWS Lambda to Amazon Bedrock using AWS SAM](s3-lambda-bedrock/nodejs/sam) (`s3-lambda-bedrock/nodejs/sam`)
- [Amazon S3 to AWS Lambda to Amazon Translate](lambda-s3-translate/python/cdk) (`lambda-s3-translate/python/cdk`)
- [Amazon S3 to AWS Lambda to Amazon Polly](lambda-s3-polly/python/sam) (`lambda-s3-polly/python/sam`)
- [Automatic Image Tagging with Amazon Rekognition](rekognition-image-moderation-tagging/python/sam) (`rekognition-image-moderation-tagging/python/sam`)
- [AWS Lambda using Amazon S3 Files](lambda-s3-files/python/sam) (`lambda-s3-files/python/sam`)

### Event-driven

Connect producers and consumers with events and streams.

- [Amazon EventBridge to AWS Lambda](eventbridge-lambda/python/cdk) (`eventbridge-lambda/python/cdk`)
- [Amazon EventBridge to AWS Lambda](eventbridge-lambda/nodejs/sam) (`eventbridge-lambda/nodejs/sam`)
- [Amazon Kinesis to AWS Lambda with enhanced fan-out](kinesis-lambda-efo/nodejs/sam) (`kinesis-lambda-efo/nodejs/sam`)
- [Amazon S3 to Amazon EventBridge to AWS Lambda](s3-eventbridge-lambda/typescript/cdk) (`s3-eventbridge-lambda/typescript/cdk`)

### Web apps on Lambda

Run a web app or API on Lambda with a function URL or Lambda Web Functions.

- [Express.js CRUD API on AWS Lambda Web Functions with Amazon DynamoDB](lambda-web-dynamodb-api/nodejs/sam) (`lambda-web-dynamodb-api/nodejs/sam`)
- [Node.js HTTP server on AWS Lambda Web Functions](lambda-web-http-server/nodejs/sam) (`lambda-web-http-server/nodejs/sam`)
- [AWS Lambda Web Adapter with Function URL](lambda-web-adapter/typescript/cdk) (`lambda-web-adapter/typescript/cdk`)
- [AWS Lambda function with a function URL](lambda-function-url/typescript/cdk) (`lambda-function-url/typescript/cdk`)
- [AWS Lambda function with a function URL](lambda-function-url/nodejs/sam) (`lambda-function-url/nodejs/sam`)
- [Real-time metrics dashboard with Server-Sent Events on AWS Lambda Web Functions](lambda-web-sse-dashboard/nodejs/awscli) (`lambda-web-sse-dashboard/nodejs/awscli`)

## Deployment Instructions

1. [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and login.

1. [Install Git](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git) and [install the AWS Serverless Application Model CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-install.html) on your local machine.

1. Create a new directory and navigate to that directory in a terminal.

1. Clone this repo

```
git clone https://github.com/aws-samples/serverless-patterns
```

Each subdirectory contains additional installation and usage instructions.

## Ownership

This project is owned, managed, and maintained by the **AWS Sererless Developer Advocacy team**.

## Disclaimer

The sample code; software libraries; command line tools; proofs of concept; templates; or other related technology (including any of the foregoing that are provided by our personnel) is provided to you as AWS Content under the AWS Customer Agreement, or the relevant written agreement between you and AWS (whichever applies). You should not use this AWS Content in your production accounts, or on production or other critical data. You are responsible for testing, securing, and optimizing the AWS Content, such as sample code, as appropriate for production grade use based on your specific quality control practices and standards. Deploying AWS Content may incur AWS charges for creating or using AWS chargeable resources, such as running Amazon EC2 instances or using Amazon S3 storage.

----
Copyright 2025 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
