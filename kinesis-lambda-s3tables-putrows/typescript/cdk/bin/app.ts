#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { KinesisLambdaS3tablesPutrowsStack } from '../lib/kinesis-lambda-s3tables-putrows-stack';

const app = new cdk.App();
new KinesisLambdaS3tablesPutrowsStack(app, 'KinesisLambdaS3tablesPutrowsStack', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
