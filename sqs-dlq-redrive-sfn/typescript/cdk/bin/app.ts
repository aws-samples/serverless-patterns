#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { SqsDlqRedriveSfnStack } from '../lib/sqs-dlq-redrive-sfn-stack';

const app = new cdk.App();
new SqsDlqRedriveSfnStack(app, 'SqsDlqRedriveSfnStack', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
