#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ElbEnvoyLambdaStack } from '../lib/elb-envoy-lambda-stack';

const app = new cdk.App();
new ElbEnvoyLambdaStack(app, 'ElbEnvoyLambdaStack', {
  description: 'Elastic Load Balancing for Envoy proxy that invokes AWS Lambda functions through a Lambda interface VPC endpoint',
});
