#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { WebhookIngressStack } from '../lib/webhook-ingress-stack';

const app = new App();

new WebhookIngressStack(app, process.env.STACK_NAME ?? 'LambdaWebhookIngress');
