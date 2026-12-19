// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { createHmac, timingSafeEqual } from 'node:crypto';

function matchesDigest(digest, signature) {
  return typeof signature === 'string' && /^[0-9a-f]{64}$/i.test(signature) &&
    timingSafeEqual(digest, Buffer.from(signature, 'hex'));
}

function verifyStripe(body, headers, secret) {
  const fields = (headers['stripe-signature'] ?? '').split(',').map((field) => field.trim().split('='));
  const timestamp = fields.find(([name]) => name === 't')?.[1];
  if (!/^\d+$/.test(timestamp ?? '') || Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) {
    return false;
  }

  const digest = createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();
  return fields.some(([name, signature]) => name === 'v1' && matchesDigest(digest, signature));
}

function verifyGitHub(body, headers, secret) {
  const signature = headers['x-hub-signature-256'];
  return signature?.startsWith('sha256=') === true &&
    matchesDigest(createHmac('sha256', secret).update(body).digest(), signature.slice(7));
}

function verifyGeneric(body, headers, secret) {
  return matchesDigest(createHmac('sha256', secret).update(body).digest(), headers['x-webhook-signature']);
}

export const verifiers = { stripe: verifyStripe, github: verifyGitHub, generic: verifyGeneric };
