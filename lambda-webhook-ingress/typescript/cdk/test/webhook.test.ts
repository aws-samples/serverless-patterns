import { IdempotencyItemAlreadyExistsError, IdempotencyItemNotFoundError } from '@aws-lambda-powertools/idempotency';
import { BasePersistenceLayer, IdempotencyRecord } from '@aws-lambda-powertools/idempotency/persistence';
import type { APIGatewayProxyEventV2, Context, SQSEvent } from 'aws-lambda';
import { createConsumer, handleDelivery } from '../src/consumer';
import { Delivery, createIngress } from '../src/ingress';
import { Provider } from '../src/providers';
import { sign } from '../src/verify';

class InMemoryPersistence extends BasePersistenceLayer {
  private readonly records = new Map<string, IdempotencyRecord>();

  protected async _putRecord(record: IdempotencyRecord): Promise<void> {
    const existing = this.records.get(record.idempotencyKey);
    if (existing && !existing.isExpired()) throw new IdempotencyItemAlreadyExistsError('exists', existing);

    this.records.set(record.idempotencyKey, record);
  }

  protected async _getRecord(idempotencyKey: string): Promise<IdempotencyRecord> {
    const record = this.records.get(idempotencyKey);
    if (!record) throw new IdempotencyItemNotFoundError();

    return record;
  }

  protected async _updateRecord(record: IdempotencyRecord): Promise<void> {
    this.records.set(record.idempotencyKey, record);
  }

  protected async _deleteRecord(record: IdempotencyRecord): Promise<void> {
    this.records.delete(record.idempotencyKey);
  }
}

const NOW = 1_765_000_000;
const SECRETS = { stripe: 'whsec_test_secret', github: 'It\'s a Secret to Everybody' };
const STRIPE_BODY = '{\n  "id": "evt_example_0001",\n  "object": "event",\n  "type": "example.created",\n  "data": { "name": "zoë" }\n}';
const STRIPE_KEY = 'stripe#evt_example_0001';
const GITHUB_BODY = 'Hello, World!';
const GITHUB_DIGEST = '757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';
const GITHUB_HEADERS = { 'x-hub-signature-256': `sha256=${GITHUB_DIGEST}`, 'x-github-delivery': '72d3162e-cc78-11e3-81ab-4c9367dc0958' };
const CONTEXT: Context = {
  callbackWaitsForEmptyEventLoop: false,
  functionName: 'ingress',
  functionVersion: '1',
  invokedFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:ingress',
  memoryLimitInMB: '256',
  awsRequestId: 'request',
  logGroupName: 'group',
  logStreamName: 'stream',
  getRemainingTimeInMillis: () => 10_000,
  done: jest.fn(),
  fail: jest.fn(),
  succeed: jest.fn()
};

beforeAll(() => {
  jest.spyOn(console, 'info').mockReturnValue();
  jest.spyOn(console, 'warn').mockReturnValue();
  jest.spyOn(console, 'error').mockReturnValue();
});

const stripe = (body = STRIPE_BODY, timestamp = NOW, secret = SECRETS.stripe) => ({ 'stripe-signature': `t=${timestamp},v1=${sign(secret, `${timestamp}.`, body)},v0=${'0'.repeat(64)}` });

const apiEvent = (path: string, body: string, headers: Record<string, string>, isBase64Encoded = false): APIGatewayProxyEventV2 => ({
  version: '2.0',
  routeKey: `POST ${path}`,
  rawPath: path,
  rawQueryString: '',
  headers: { 'content-type': 'application/json', ...headers },
  body: isBase64Encoded ? Buffer.from(body).toString('base64') : body,
  isBase64Encoded,
  requestContext: {
    accountId: '123456789012',
    apiId: 'api',
    domainName: 'api.example.test',
    domainPrefix: 'api',
    http: { method: 'POST', path, protocol: 'HTTP/1.1', sourceIp: '203.0.113.1', userAgent: 'sender/1.0' },
    requestId: 'request',
    routeKey: `POST ${path}`,
    stage: '$default',
    time: 'now',
    timeEpoch: NOW * 1000
  }
});

const setup = () => {
  const clock = { now: NOW };
  const saved = new Map<string, Delivery>();
  const sent: string[] = [];
  const ingress = createIngress({
    secret: async (provider: Provider) => SECRETS[provider],
    save: async (delivery) => {
      saved.set(delivery.deliveryKey, delivery);
    },
    send: async (_provider, deliveryKey) => {
      sent.push(deliveryKey);
    },
    persistence: new InMemoryPersistence(),
    now: () => clock.now
  });

  return { clock, saved, sent, post: (path: string, body: string, headers: Record<string, string>, isBase64Encoded = false) => ingress(apiEvent(path, body, headers, isBase64Encoded), CONTEXT) };
};

describe('ingress', () => {
  it('accepts a signed event, stores the raw bytes and queues the delivery key', async () => {
    const { saved, sent, post } = setup();

    expect((await post('/webhooks/stripe', STRIPE_BODY, stripe())).statusCode).toBe(202);
    expect(saved.get(STRIPE_KEY)?.rawBody).toBe(STRIPE_BODY);
    expect(sent).toEqual([STRIPE_KEY]);
  });

  it('checks a base64 body against the decoded bytes', async () => {
    const { sent, post } = setup();

    expect((await post('/webhooks/stripe', STRIPE_BODY, stripe(), true)).statusCode).toBe(202);
    expect(sent).toHaveLength(1);
  });

  it('answers 202 for a repeated delivery ID and stores and queues once', async () => {
    const { clock, saved, sent, post } = setup();
    await post('/webhooks/stripe', STRIPE_BODY, stripe());
    clock.now = NOW + 30;

    expect((await post('/webhooks/stripe', STRIPE_BODY, stripe(STRIPE_BODY, NOW + 30))).statusCode).toBe(202);
    expect(saved.size).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it('accepts the published GitHub test vector and keys the delivery by the signed digest', async () => {
    const { sent, post } = setup();

    expect((await post('/webhooks/github', GITHUB_BODY, GITHUB_HEADERS)).statusCode).toBe(202);
    expect(sent).toEqual([`github#${GITHUB_DIGEST}`]);
  });

  it('accepts the event when any v1 value matches, as during a secret rotation', async () => {
    const { sent, post } = setup();
    const headers = { 'stripe-signature': `t=${NOW},v1=${'0'.repeat(64)},v1=${sign(SECRETS.stripe, `${NOW}.`, STRIPE_BODY)}` };

    expect((await post('/webhooks/stripe', STRIPE_BODY, headers)).statusCode).toBe(202);
    expect(sent).toHaveLength(1);
  });

  it('accepts a timestamp at the 5 minute edge', async () => {
    expect((await setup().post('/webhooks/stripe', STRIPE_BODY, stripe(STRIPE_BODY, NOW - 300))).statusCode).toBe(202);
  });

  it.each([
    ['a wrong secret', '/webhooks/stripe', STRIPE_BODY, stripe(STRIPE_BODY, NOW, 'whsec_other')],
    ['a missing header', '/webhooks/stripe', STRIPE_BODY, {}],
    ['a signature that is not hex', '/webhooks/stripe', STRIPE_BODY, { 'stripe-signature': `t=${NOW},v1=not-hex` }],
    ['a signature of the wrong length', '/webhooks/stripe', STRIPE_BODY, { 'stripe-signature': `t=${NOW},v1=abcd` }],
    ['a body changed after signing', '/webhooks/stripe', `${STRIPE_BODY} `, stripe()],
    ['a timestamp 6 minutes old', '/webhooks/stripe', STRIPE_BODY, stripe(STRIPE_BODY, NOW - 360)],
    ['a timestamp 6 minutes ahead', '/webhooks/stripe', STRIPE_BODY, stripe(STRIPE_BODY, NOW + 360)],
    ['a GitHub body changed after signing', '/webhooks/github', `${GITHUB_BODY}!`, GITHUB_HEADERS],
    ['a GitHub header without the sha256= prefix', '/webhooks/github', GITHUB_BODY, { 'x-hub-signature-256': GITHUB_DIGEST }]
  ])('rejects %s with 401 and writes nothing', async (_name, path, body, headers) => {
    const { saved, sent, post } = setup();

    const response = await post(path, body, headers);

    expect(response.statusCode).toBe(401);
    expect(response.body).toBe(JSON.stringify({ message: 'invalid signature' }));
    expect(saved.size).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('rejects a signed body with no event ID as 400, an oversize body as 413 and an unknown path as 404', async () => {
    const { post } = setup();
    const body = '{"type":"example.created"}';

    expect((await post('/webhooks/stripe', body, stripe(body))).statusCode).toBe(400);
    expect((await post('/webhooks/stripe', 'x'.repeat(256 * 1024 + 1), {})).statusCode).toBe(413);
    expect((await post('/webhooks/other', '{}', {})).statusCode).toBe(404);
  });
});

describe('handleDelivery', () => {
  it('accepts a JSON body and throws on any other body, so SQS retries it', async () => {
    jest.spyOn(console, 'info').mockReturnValue();

    await expect(handleDelivery({ deliveryKey: STRIPE_KEY, rawBody: '{"id":"evt_example_0001"}' })).resolves.toBeUndefined();
    await expect(handleDelivery({ deliveryKey: STRIPE_KEY, rawBody: 'not json' })).rejects.toThrow();
  });
});

describe('consumer', () => {
  const stored = { deliveryKey: STRIPE_KEY, rawBody: '{"id":"evt_example_0001"}' };
  const event = (...keys: string[]): SQSEvent => ({
    Records: keys.map((key, index) => ({
      messageId: `message-${index}`,
      receiptHandle: 'handle',
      body: JSON.stringify({ deliveryKey: key }),
      attributes: { ApproximateReceiveCount: '1', SentTimestamp: '0', SenderId: 'sender', ApproximateFirstReceiveTimestamp: '0' },
      messageAttributes: {},
      md5OfBody: 'md5',
      eventSource: 'aws:sqs',
      eventSourceARN: 'arn:aws:sqs:us-east-1:123456789012:queue',
      awsRegion: 'us-east-1'
    }))
  });

  it('marks a handled delivery processed and reports only the failed message for retry', async () => {
    const markProcessed = jest.fn();
    const consumer = createConsumer({ load: async (key) => (key === STRIPE_KEY ? stored : undefined), handle: jest.fn(), markProcessed });

    expect(await consumer(event(STRIPE_KEY, 'stripe#missing'))).toEqual({ batchItemFailures: [{ itemIdentifier: 'message-1' }] });
    expect(markProcessed).toHaveBeenCalledTimes(1);
    expect(markProcessed).toHaveBeenCalledWith(STRIPE_KEY);
  });

  it('reports a message whose handler throws, so SQS retries it and then moves it to the dead-letter queue', async () => {
    const consumer = createConsumer({ load: async () => stored, handle: jest.fn().mockRejectedValue(new Error('failed')), markProcessed: jest.fn() });

    expect(await consumer(event(STRIPE_KEY))).toEqual({ batchItemFailures: [{ itemIdentifier: 'message-0' }] });
  });
});
