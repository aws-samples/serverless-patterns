import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';

// TENANTS maps an API key ID to { tenant, profileArn }; the stack builds it. Parsing at load fails fast on a bad value.
const TENANTS = JSON.parse(process.env.TENANTS);
// Two attempts of at most 10 seconds each finish inside the 25 second function timeout, so a slow call returns 502, not a 504.
const client = new BedrockRuntimeClient({ maxAttempts: 2, requestHandler: { requestTimeout: 10000 } });

const reply = (statusCode, body) => ({
  statusCode,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

export const handler = async (event) => {
  // API Gateway sets apiKeyId from the x-api-key header after it checks the key against the usage plan.
  const entry = TENANTS[event.requestContext.identity.apiKeyId];
  if (!entry) return reply(403, { message: 'No tenant for this API key' });

  // API Gateway validates the body only when the content type is application/json, so the function checks the prompt too.
  let prompt;
  try {
    ({ prompt } = JSON.parse(event.body));
  } catch {
    // not JSON: prompt stays undefined
  }
  if (typeof prompt !== 'string' || [...prompt].length < 1 || [...prompt].length > 1000) {
    return reply(400, { message: 'prompt must be a string of 1 to 1000 characters' });
  }

  try {
    // The tenant's own application inference profile is the model ID, so Amazon Bedrock meters this call to that tenant.
    const response = await client.send(new ConverseCommand({
      modelId: entry.profileArn,
      messages: [{ role: 'user', content: [{ text: prompt }] }],
      inferenceConfig: { maxTokens: 200 },
    }));
    return reply(200, {
      tenant: entry.tenant,
      answer: response.output.message.content[0].text,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
    });
  } catch (err) {
    console.error(JSON.stringify({ tenant: entry.tenant, error: err.name, message: err.message }));
    return reply(502, { message: 'Model call failed' });
  }
};
