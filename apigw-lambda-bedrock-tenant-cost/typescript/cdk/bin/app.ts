#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ApigwLambdaBedrockTenantCostStack } from '../lib/apigw-lambda-bedrock-tenant-cost-stack';

const app = new cdk.App();
new ApigwLambdaBedrockTenantCostStack(app, 'ApigwLambdaBedrockTenantCostStack', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
