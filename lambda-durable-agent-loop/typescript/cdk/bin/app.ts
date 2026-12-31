#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { LambdaDurableAgentLoopStack } from '../lib/lambda-durable-agent-loop-stack';

const app = new App();
new LambdaDurableAgentLoopStack(app, 'LambdaDurableAgentLoopStack');
