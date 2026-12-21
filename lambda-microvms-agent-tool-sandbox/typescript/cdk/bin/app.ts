#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { SandboxStack } from '../lib/sandbox-stack';

new SandboxStack(new App(), 'LambdaMicrovmsToolSandbox');
