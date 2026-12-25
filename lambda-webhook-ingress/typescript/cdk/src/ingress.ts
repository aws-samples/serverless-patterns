import { IdempotencyConfig, makeIdempotent } from '@aws-lambda-powertools/idempotency';
import { BasePersistenceLayer } from '@aws-lambda-powertools/idempotency/persistence';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, Context } from 'aws-lambda';
import { PROVIDER_NAMES, Provider } from './providers';
import { UNAUTHORIZED, verifyGithub, verifyStripe } from './verify';

const ACCEPTED = 202;
const NOT_FOUND = 404;
const TOO_LARGE = 413;
const MAX_BODY_BYTES = 256 * 1024;
const IDEMPOTENCY_SECONDS = 7 * 24 * 60 * 60;
const VERIFIERS = { stripe: verifyStripe, github: verifyGithub };

export interface Delivery {
  deliveryKey: string;
  provider: Provider;
  rawBody: string;
  receivedAt: number;
}

export interface IngressDeps {
  secret: (provider: Provider) => Promise<string>;
  save: (delivery: Delivery) => Promise<void>;
  send: (provider: Provider, deliveryKey: string) => Promise<void>;
  persistence: BasePersistenceLayer;
  now: () => number;
}

const reply = (statusCode: number, message: string): APIGatewayProxyStructuredResultV2 => ({
  statusCode,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ message })
});

/**
 * Builds the webhook handler: verify the signature, then store the raw payload and queue its key once per delivery ID.
 * shortcut: the payload is stored as UTF-8 text, which fits JSON senders. Store base64 for binary bodies.
 */
export const createIngress = (deps: IngressDeps) => {
  const config = new IdempotencyConfig({ eventKeyJmesPath: 'deliveryKey', expiresAfterSeconds: IDEMPOTENCY_SECONDS });
  const accept = makeIdempotent(async (delivery: Delivery) => {
    await deps.save(delivery);
    await deps.send(delivery.provider, delivery.deliveryKey);

    return delivery.deliveryKey;
  }, { persistenceStore: deps.persistence, config });

  return async (event: APIGatewayProxyEventV2, context: Context): Promise<APIGatewayProxyStructuredResultV2> => {
    config.registerLambdaContext(context);
    const provider = PROVIDER_NAMES.find((name) => event.rawPath === `/webhooks/${name}`);
    if (!provider) return reply(NOT_FOUND, 'not found');

    const body = Buffer.from(event.body ?? '', event.isBase64Encoded ? 'base64' : 'utf8');
    if (body.byteLength > MAX_BODY_BYTES) return reply(TOO_LARGE, 'payload too large');

    const secret = await deps.secret(provider);
    const verdict = VERIFIERS[provider]({ body, headers: event.headers, secret, now: deps.now() });
    if ('reason' in verdict) {
      console.warn(JSON.stringify({ message: 'Rejected delivery', provider, reason: verdict.reason }));

      return reply(verdict.status, verdict.status === UNAUTHORIZED ? 'invalid signature' : verdict.reason);
    }

    const deliveryKey = `${provider}#${verdict.deliveryId}`;
    console.info(JSON.stringify({ message: 'Accepting delivery', deliveryKey }));
    await accept({ deliveryKey, provider, rawBody: body.toString('utf8'), receivedAt: deps.now() });

    return reply(ACCEPTED, 'accepted');
  };
};
