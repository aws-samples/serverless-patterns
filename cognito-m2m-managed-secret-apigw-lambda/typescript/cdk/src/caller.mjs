// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';

const { SECRET_ARN, TOKEN_URL, API_URL, SCOPE } = process.env;
for (const [name, value] of Object.entries({ SECRET_ARN, TOKEN_URL, API_URL, SCOPE })) {
  if (!value) throw new Error(`Environment variable ${name} is not set`);
}
// Refresh the cached secret more often than it rotates (7 days by default).
const CACHE_TTL_MS = Number(process.env.SECRET_CACHE_TTL_SECONDS ?? 3600) * 1000;
if (!Number.isFinite(CACHE_TTL_MS)) throw new Error('SECRET_CACHE_TTL_SECONDS must be a number');

const secretsManager = new SecretsManagerClient({ requestHandler: { requestTimeout: 3000, connectionTimeout: 1000 } });
let cached; // { clientId, clientSecret, versionId, readAt }, kept while the execution environment is warm

async function readSecret() {
  if (cached && Date.now() - cached.readAt < CACHE_TTL_MS) return cached;
  try {
    const res = await secretsManager.send(new GetSecretValueCommand({ SecretId: SECRET_ARN }));
    const value = JSON.parse(res.SecretString);
    cached = { clientId: value.userPoolClientId, clientSecret: value.clientSecretValue, versionId: res.VersionId, readAt: Date.now() };
    return cached;
  } catch (err) {
    console.error('Reading the client secret failed', err.name);
    throw err;
  }
}

async function requestToken(secret) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: `Basic ${Buffer.from(`${secret.clientId}:${secret.clientSecret}`).toString('base64')}`,
    },
    body: new URLSearchParams({ grant_type: 'client_credentials', scope: SCOPE }),
    signal: AbortSignal.timeout(5000),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

export const handler = async () => {
  let secret = await readSecret();
  let token = await requestToken(secret);
  let retried = false;

  // Amazon Cognito stops accepting the older secret during the next rotation, so a cached copy can stop working.
  // If the token endpoint cannot verify the secret, read it again and retry once, as the documentation recommends.
  // The documentation names no error code; HTTP 400 with invalid_client is the response this pattern treats as that case.
  if (token.status === 400 && token.body.error === 'invalid_client') {
    cached = undefined;
    secret = await readSecret();
    token = await requestToken(secret);
    retried = true;
  }
  console.info(JSON.stringify({ secretVersionId: secret.versionId, retried, tokenStatus: token.status }));

  if (token.status !== 200) {
    return { statusCode: token.status, secretVersionId: secret.versionId, retried, apiStatus: null, body: { error: token.body.error } };
  }
  const api = await fetch(`${API_URL}/orders`, {
    headers: { authorization: `Bearer ${token.body.access_token}` },
    signal: AbortSignal.timeout(5000),
  });
  const body = await api.json().catch(() => ({}));
  return { statusCode: api.status, secretVersionId: secret.versionId, retried, apiStatus: api.status, body };
};
