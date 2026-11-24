#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LambdaVersionEventsSfnAliasPromotionStack } from '../lib/lambda-version-events-sfn-alias-promotion-stack';

const app = new cdk.App();
new LambdaVersionEventsSfnAliasPromotionStack(app, 'LambdaVersionEventsSfnAliasPromotionStack', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
