#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { Route53RecordProtectionEventbridgeSqsStack } from '../lib/route53-record-protection-eventbridge-sqs-stack';

const app = new cdk.App();
new Route53RecordProtectionEventbridgeSqsStack(app, 'Route53RecordProtectionEventbridgeSqsStack', {
  // The Region comes from your AWS CLI configuration. The stack checks that it is us-east-1,
  // because Amazon Route 53 events reach Amazon EventBridge there only.
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
