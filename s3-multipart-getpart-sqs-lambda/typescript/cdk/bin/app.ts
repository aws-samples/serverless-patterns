#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { S3MultipartGetpartSqsLambdaStack } from '../lib/s3-multipart-getpart-sqs-lambda-stack';

const app = new cdk.App();
new S3MultipartGetpartSqsLambdaStack(app, 'S3MultipartGetpartSqsLambdaStack', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
