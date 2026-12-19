// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import http from 'node:http';
import express from 'express';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { verifiers } from './lib/verify.js';

const [host, port = '3000'] = (process.env.AWS_LAMBDA_HTTP_ENDPOINT ?? '0.0.0.0:3000').split(':');
const tableName = process.env.TABLE_NAME;
const secretArn = process.env.SIGNING_SECRET_ARN;

if (!tableName || !secretArn) {
  throw new Error('TABLE_NAME and SIGNING_SECRET_ARN are required');
}

async function loadSigningSecrets() {
  try {
    const client = new SecretsManagerClient({});
    const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: secretArn }));
    const values = JSON.parse(SecretString);
    if (Object.keys(verifiers).every((provider) =>
      typeof values?.[provider] === 'string' && values[provider].length >= 16)) {
      return values;
    }
  } catch {
    // Keep secret values and provider responses out of startup logs.
  }
  throw new Error('Could not load all three signing keys from Secrets Manager');
}

const signingSecrets = await loadSigningSecrets();
const dynamodb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const app = express();

app.get('/health', (_req, res) => res.json({ status: 'healthy' }));

app.post('/webhooks/:provider', express.raw({ type: '*/*', limit: '256kb', inflate: false }), async (req, res) => {
  const { provider } = req.params;
  if (!Object.hasOwn(verifiers, provider)) {
    return res.status(400).json({ error: 'Unknown provider' });
  }

  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!verifiers[provider](rawBody, req.headers, signingSecrets[provider])) {
    return res.status(401).json({ error: 'Invalid signature' });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Invalid JSON payload' });
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return res.status(400).json({ error: 'Expected a JSON object' });
  }

  const id = provider === 'github' ? req.get('x-github-delivery') : payload.id;
  if (typeof id !== 'string' || !id.trim()) {
    return res.status(400).json({ error: 'A nonempty event ID is required' });
  }
  const eventId = `${provider}:${id}`;
  if (Buffer.byteLength(eventId) > 2048) {
    return res.status(400).json({ error: 'Event ID is too long' });
  }

  const receivedAt = new Date();
  try {
    await dynamodb.send(new PutCommand({
      TableName: tableName,
      Item: {
        eventId,
        provider,
        eventType: payload.type || payload.action || req.get('x-github-event') || 'unknown',
        payload,
        receivedAt: receivedAt.toISOString(),
        ttl: Math.floor(receivedAt.getTime() / 1000) + 30 * 86400,
      },
      ConditionExpression: 'attribute_not_exists(eventId)',
    }));
    return res.status(200).json({ success: true, eventId });
  } catch (error) {
    if (error.name === 'ConditionalCheckFailedException') {
      return res.status(200).json({ success: true, eventId, duplicate: true });
    }
    console.error('Failed to store webhook event:', error.name);
    return res.status(500).json({ error: 'Failed to store event' });
  }
});

const server = http.createServer(app);
server.listen(Number(port), host, () => console.log('Webhook receiver is listening'));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
