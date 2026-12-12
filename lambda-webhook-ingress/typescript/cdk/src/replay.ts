import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { Provider, label } from './providers';

export interface ReplayDeps {
  provider: (deliveryKey: string) => Promise<Provider | undefined>;
  queue: (provider: Provider) => Promise<string | undefined>;
  send: (queueUrl: string, deliveryKey: string) => Promise<void>;
}

/** Queues a stored delivery again, on the queue of its sender. */
export const replay = async (deps: ReplayDeps, deliveryKey: string): Promise<void> => {
  const provider = await deps.provider(deliveryKey);
  if (!provider) throw new Error(`No stored delivery ${deliveryKey}`);

  const queueUrl = await deps.queue(provider);
  if (!queueUrl) throw new Error(`No queue for ${provider}`);

  await deps.send(queueUrl, deliveryKey);
};

const main = async (): Promise<void> => {
  const [deliveryKey, stackName = 'LambdaWebhookIngress'] = process.argv.slice(2);
  if (!deliveryKey) throw new Error('Usage: npm run replay -- <deliveryKey> [stackName]');

  const { Stacks } = await new CloudFormationClient({}).send(new DescribeStacksCommand({ StackName: stackName }));
  const outputs = new Map((Stacks?.at(0)?.Outputs ?? []).map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]));
  const documents = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const sqs = new SQSClient({});
  await replay({
    provider: async (key) => (await documents.send(new GetCommand({ TableName: outputs.get('DeliveriesTable'), Key: { deliveryKey: key } }))).Item?.provider,
    queue: async (provider) => outputs.get(`${label(provider)}QueueUrl`),
    send: async (QueueUrl, key) => {
      await sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: JSON.stringify({ deliveryKey: key }) }));
    }
  }, deliveryKey);
  console.info(`Queued ${deliveryKey} again`);
};

if (require.main === module) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
