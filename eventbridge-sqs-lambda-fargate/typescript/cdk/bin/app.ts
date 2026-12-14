#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { EventbridgeSqsLambdaFargateStack } from '../lib/eventbridge-sqs-lambda-fargate-stack';

const app = new App();

new EventbridgeSqsLambdaFargateStack(app, 'EventbridgeSqsLambdaFargateStack', {
  // Resolving the account and Region from the environment lets the stack pick
  // real Availability Zones for the VPC instead of placeholders.
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});

app.synth();
