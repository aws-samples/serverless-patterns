import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { CreateMicrovmAuthTokenCommand, LambdaMicrovmsClient, ResourceNotFoundException, RunMicrovmCommand, TerminateMicrovmCommand } from '@aws-sdk/client-lambda-microvms';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, paginateQuery } from '@aws-sdk/lib-dynamodb';
import type { LambdaFunctionURLEvent } from 'aws-lambda';
import { AuditEvent } from './job';
import { Reply, Run, Vm, clientToken, createOrchestrator, credentialRequest } from './orchestrator';

const TOOL_PORT = 8080;
const TOKEN_MINUTES = 5;
const SEND_TIMEOUT_MS = 5000;
const SEND_ATTEMPTS = 3;
const RETRY_MS = 1000;
const ACCEPTED = 202;
const CONFLICT = 409;
const BAD_GATEWAY = 502;
const AUTH_HEADER = 'X-aws-proxy-auth';
const PORT_HEADER = 'X-aws-proxy-port';

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);

  return value;
};

const RUNS_TABLE = env('RUNS_TABLE');
const AUDIT_TABLE = env('AUDIT_TABLE');
const documents = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const microvms = new LambdaMicrovmsClient({});
const sts = new STSClient({});

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const ifAllowed = (write: Promise<object>): Promise<boolean> => write.then(() => true, (error) => {
  if (error instanceof ConditionalCheckFailedException) return false;

  throw error;
});

const post = async (vm: Vm, token: string, body: string, attempt = 1): Promise<number> => {
  const response = await fetch(`https://${vm.endpoint}/execute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [AUTH_HEADER]: token, [PORT_HEADER]: String(TOOL_PORT) },
    body,
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
  });
  const acceptedBefore = response.status === CONFLICT && attempt > 1;
  const retry = response.status === BAD_GATEWAY && attempt < SEND_ATTEMPTS;
  if (acceptedBefore) return ACCEPTED;
  if (!retry) return response.status;

  await pause(RETRY_MS);

  return post(vm, token, body, attempt + 1);
};

const orchestrator = createOrchestrator({
  create: (run) => ifAllowed(documents.send(new PutCommand({ TableName: RUNS_TABLE, Item: { ...run }, ConditionExpression: 'attribute_not_exists(runId)' }))),
  load: async (runId) => {
    const { Item } = await documents.send(new GetCommand({ TableName: RUNS_TABLE, Key: { runId }, ConsistentRead: true }));
    const run: Run | undefined = Item && { runId: Item.runId, state: Item.state, tool: Item.tool, args: Item.args, deadline: Item.deadline, microvmId: Item.microvmId, endpoint: Item.endpoint, result: Item.result };

    return run;
  },
  move: (runId, from, to, fields = {}) => {
    const names = ['state', ...Object.keys(fields)];

    return ifAllowed(documents.send(new UpdateCommand({
      TableName: RUNS_TABLE,
      Key: { runId },
      UpdateExpression: `SET ${names.map((name) => `#${name} = :${name}`).join(', ')}`,
      ConditionExpression: `#state IN (${from.map((_state, index) => `:from${index}`).join(', ')})`,
      ExpressionAttributeNames: Object.fromEntries(names.map((name) => [`#${name}`, name])),
      ExpressionAttributeValues: Object.fromEntries([
        [':state', to],
        ...Object.entries(fields).map(([name, value]) => [`:${name}`, value]),
        ...from.map((state, index) => [`:from${index}`, state])
      ])
    })));
  },
  events: async (runId) => {
    const pages = await Array.fromAsync(paginateQuery({ client: documents }, {
      TableName: AUDIT_TABLE,
      KeyConditionExpression: 'runId = :runId',
      ExpressionAttributeValues: { ':runId': runId },
      ConsistentRead: true
    }));
    const events: AuditEvent[] = pages.flatMap((page) => page.Items ?? []).map((item) => ({
      runId: item.runId, seq: item.seq, action: item.action, target: item.target, outcome: item.outcome, at: item.at, detail: item.detail
    }));

    return events;
  },
  mint: async (runId) => {
    const { Credentials: credentials } = await sts.send(new AssumeRoleCommand(credentialRequest(env('TOOL_ROLE_ARN'), env('AUDIT_TABLE_ARN'), runId, env('AUDIT_VPCE'))));
    const { AccessKeyId: accessKeyId, SecretAccessKey: secretAccessKey, SessionToken: sessionToken } = credentials ?? {};
    if (!accessKeyId || !secretAccessKey || !sessionToken) throw new Error('AssumeRole returned no credentials');

    return { accessKeyId, secretAccessKey, sessionToken };
  },
  start: async (runId, seconds) => {
    const [imageIdentifier, ingress, egress] = [env('IMAGE_ARN'), env('INGRESS_CONNECTOR'), env('EGRESS_CONNECTOR')];
    const { microvmId, endpoint } = await microvms.send(new RunMicrovmCommand({
      imageIdentifier,
      ingressNetworkConnectors: [ingress],
      egressNetworkConnectors: [egress],
      maximumDurationInSeconds: seconds,
      clientToken: clientToken([imageIdentifier, ingress, egress], runId)
    }));
    if (!microvmId || !endpoint) throw new Error('RunMicrovm returned no MicroVM');

    return { microvmId, endpoint };
  },
  send: async (vm, job) => {
    const { authToken } = await microvms.send(new CreateMicrovmAuthTokenCommand({ microvmIdentifier: vm.microvmId, expirationInMinutes: TOKEN_MINUTES, allowedPorts: [{ port: TOOL_PORT }] }));
    const token = authToken?.[AUTH_HEADER];
    if (!token) throw new Error('CreateMicrovmAuthToken returned no token');

    return post(vm, token, JSON.stringify(job));
  },
  stop: async (microvmId) => {
    await microvms.send(new TerminateMicrovmCommand({ microvmIdentifier: microvmId })).catch((error) => {
      if (!(error instanceof ResourceNotFoundException)) throw error;
    });
  },
  auditTable: AUDIT_TABLE,
  region: env('AWS_REGION'),
  now: () => Math.floor(Date.now() / 1000)
});

export const handler = (event: LambdaFunctionURLEvent): Promise<Reply> => orchestrator({
  method: event.requestContext.http.method,
  path: event.rawPath,
  body: Buffer.from(event.body ?? '', event.isBase64Encoded ? 'base64' : 'utf8').toString('utf8')
});
