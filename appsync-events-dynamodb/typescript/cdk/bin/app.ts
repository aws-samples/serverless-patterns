#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { AppSyncEventsDynamoDbStack } from '../lib/appsync-events-dynamodb-stack';

const app = new cdk.App();
new AppSyncEventsDynamoDbStack(app, 'AppSyncEventsDynamoDbStack', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
