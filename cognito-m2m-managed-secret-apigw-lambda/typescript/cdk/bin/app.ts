#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import * as cdk from 'aws-cdk-lib';
import { CognitoM2mManagedSecretStack } from '../lib/cognito-m2m-managed-secret-stack';

const app = new cdk.App();
new CognitoM2mManagedSecretStack(app, 'CognitoM2mManagedSecretStack', {
  description:
    'Amazon Cognito app client secret managed and rotated in AWS Secrets Manager, read by an AWS Lambda caller that calls an Amazon API Gateway HTTP API with a JWT authorizer',
});
