import { createServer, ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { text } from 'node:stream/consumers';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { AuditEvent, Job } from '../job';
import { execute } from './tools';

const TOOL_PORT = 8080;
const HOOK_PORT = 9000;
const OK = 200;
const ACCEPTED = 202;
const NOT_FOUND = 404;
const BAD_REQUEST = 400;
const CONFLICT = 409;
const EXECUTE = 'POST /execute';

const now = (): number => Math.floor(Date.now() / 1000);
const answer = (response: ServerResponse, status: number): void => {
  response.writeHead(status).end();
};

const parse = (raw: string): Job | undefined => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

const run = async (job: Job): Promise<void> => {
  const documents = DynamoDBDocumentClient.from(new DynamoDBClient({ region: job.region, credentials: job.credentials }));
  const put = async (event: AuditEvent): Promise<void> => {
    await documents.send(new PutCommand({ TableName: job.auditTable, Item: { ...event } }));
  };
  await execute(job, { put, fetch, now, sleep });
};

let started = false;

createServer(async (request, response) => {
  const route = `${request.method} ${request.url}`;
  if (route !== EXECUTE) return answer(response, NOT_FOUND);

  const job = parse(await text(request));
  if (!job) return answer(response, BAD_REQUEST);
  if (started) return answer(response, CONFLICT);

  started = true;
  answer(response, ACCEPTED);
  await run(job).catch((error) => console.error(JSON.stringify({ message: 'Tool run failed', runId: job.runId, error: String(error) })));
}).listen(TOOL_PORT);

createServer((_request, response) => answer(response, OK)).listen(HOOK_PORT);
