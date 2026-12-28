#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { FargateSnsSqsS3Stack } from '../lib/fargate-sns-sqs-s3-stack';

const { CDK_DEFAULT_ACCOUNT: account, CDK_DEFAULT_REGION: region } = process.env;

const app = new cdk.App();
new FargateSnsSqsS3Stack(app, 'FargateSnsSqsS3Stack', { env: { account, region } });
