import { DynamoDBPersistenceLayer } from '@aws-lambda-powertools/idempotency/dynamodb';
import { getSecret } from '@aws-lambda-powertools/parameters/secrets';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { createConsumer, handleDelivery } from './consumer';
import { createIngress } from './ingress';
import { Provider, envName } from './providers';

const SECRET_CACHE_SECONDS = 300;
const TABLE = process.env.DELIVERIES_TABLE;
const documents = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sqs = new SQSClient({});

export const ingress = createIngress({
  secret: async (provider: Provider) => {
    const secret = await getSecret(process.env[envName(provider, 'SECRET_ARN')] ?? '', { maxAge: SECRET_CACHE_SECONDS });
    if (typeof secret !== 'string' || secret === '') throw new Error(`The ${provider} signing secret is empty`);

    return secret;
  },
  save: async (delivery) => {
    await documents.send(new PutCommand({ TableName: TABLE, Item: { ...delivery, status: 'RECEIVED' } }));
  },
  send: async (provider, deliveryKey) => {
    await sqs.send(new SendMessageCommand({ QueueUrl: process.env[envName(provider, 'QUEUE_URL')], MessageBody: JSON.stringify({ deliveryKey }) }));
  },
  persistence: new DynamoDBPersistenceLayer({ tableName: process.env.IDEMPOTENCY_TABLE ?? '' }),
  now: () => Math.floor(Date.now() / 1000)
});

export const consumer = createConsumer({
  load: async (deliveryKey) => {
    const { Item } = await documents.send(new GetCommand({ TableName: TABLE, Key: { deliveryKey }, ConsistentRead: true }));

    return Item ? { deliveryKey: Item.deliveryKey, rawBody: Item.rawBody } : undefined;
  },
  handle: handleDelivery,
  markProcessed: async (deliveryKey) => {
    await documents.send(new UpdateCommand({
      TableName: TABLE,
      Key: { deliveryKey },
      UpdateExpression: 'SET #status = :processed ADD processedCount :one',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':processed': 'PROCESSED', ':one': 1 }
    }));
  }
});
