import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { AuditEvent, Credentials, Job, Outcome, RESULT_SEQ, Step, TOOL_NAMES, ToolArgs, ToolName } from './job';

const OK = 200;
const ACCEPTED = 202;
const BAD_REQUEST = 400;
const NOT_FOUND = 404;
const CONFLICT = 409;
const BAD_GATEWAY = 502;
const DEFAULT_SECONDS = 300;
const MIN_SECONDS = 30;
const MAX_SECONDS = 900;
const MAX_ERROR_CHARS = 500;
const RUN_ID = new RegExp('^[A-Za-z0-9_-]{1,64}$');
const RUNS_PATH = new RegExp('^/runs(?:/([^/]+)(/cancel)?)?$');
const HTTPS = 'https:';
const BRACKETS = new RegExp('^\\[|\\]$', 'g');
const CREDENTIAL_SECONDS = 900;
const MAX_SESSION_NAME = 64;
const CLIENT_TOKEN_CHARS = 32;
const TIME_LIMIT_REACHED = 'time limit reached';

export type RunState = 'STARTING' | 'RUNNING' | 'FINISHED' | 'FAILED' | 'CANCELLED';

export interface RunFields {
  microvmId?: string;
  endpoint?: string;
  result?: string;
}

export interface Run extends RunFields {
  runId: string;
  state: RunState;
  tool: ToolName;
  args: ToolArgs;
  deadline: number;
}

export interface Vm {
  microvmId: string;
  endpoint: string;
}

export interface Request {
  method: string;
  path: string;
  body: string;
}

export interface Reply {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

export interface OrchestratorDeps {
  create: (run: Run) => Promise<boolean>;
  load: (runId: string) => Promise<Run | undefined>;
  move: (runId: string, from: RunState[], to: RunState, fields?: RunFields) => Promise<boolean>;
  events: (runId: string) => Promise<AuditEvent[]>;
  mint: (runId: string) => Promise<Credentials>;
  start: (runId: string, seconds: number) => Promise<Vm>;
  send: (vm: Vm, job: Job) => Promise<number>;
  stop: (microvmId: string) => Promise<void>;
  auditTable: string;
  region: string;
  now: () => number;
}

interface RunRequest {
  runId?: string;
  tool?: string;
  args?: Partial<ToolArgs>;
  timeLimitSeconds?: number;
}

const reply = (statusCode: number, body: object): Reply => ({
  statusCode,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body)
});

const isDomainUrl = (url: string): boolean => {
  if (!URL.canParse(url)) return false;

  const { protocol, hostname } = new URL(url);

  return protocol === HTTPS && isIP(hostname.replace(BRACKETS, '')) === 0;
};

const parse = (raw: string): RunRequest | undefined => {
  try {
    return JSON.parse(raw || '{}') ?? {};
  } catch {
    return undefined;
  }
};

/**
 * Session policy for one run: the credentials can only write audit events whose partition key is this run's ID, through the audit gateway endpoint.
 */
export const sessionPolicy = (auditTableArn: string, runId: string, vpceId: string): string => JSON.stringify({
  Version: '2012-10-17',
  Statement: [{
    Effect: 'Allow',
    Action: 'dynamodb:PutItem',
    Resource: auditTableArn,
    Condition: {
      'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': [runId] },
      Null: { 'dynamodb:LeadingKeys': 'false' },
      StringEquals: { 'aws:SourceVpce': vpceId }
    }
  }]
});

/**
 * The STS request for one run's credentials: a session named for the run, the shortest duration STS allows, and the run's session policy.
 */
export const credentialRequest = (roleArn: string, auditTableArn: string, runId: string, vpceId: string) => ({
  RoleArn: roleArn,
  RoleSessionName: `run-${runId}`.slice(0, MAX_SESSION_NAME),
  DurationSeconds: CREDENTIAL_SECONDS,
  Policy: sessionPolicy(auditTableArn, runId, vpceId)
});

/**
 * The RunMicrovm client token for one run on one stack. A token is scoped to the account and Region, and reusing it with different request
 * parameters is rejected, so it covers the request's parameters (the stack's image and network connectors) as well as the run ID.
 * The same stack and run ID always give the same token, so a retry of one run stays idempotent.
 */
export const clientToken = (stack: string[], runId: string): string => createHash('sha256').update(JSON.stringify([...stack, runId])).digest('hex').slice(0, CLIENT_TOKEN_CHARS);

/**
 * Builds the run API: start a run in its own MicroVM, read its state and audit events, and cancel it.
 */
export const createOrchestrator = (deps: OrchestratorDeps) => {
  const job = (run: Run, credentials: Credentials): Job => ({
    runId: run.runId,
    tool: run.tool,
    args: run.args,
    deadline: run.deadline,
    auditTable: deps.auditTable,
    region: deps.region,
    credentials
  });

  const launch = async (run: Run, seconds: number): Promise<Reply> => {
    let vm: Vm | undefined;
    try {
      const credentials = await deps.mint(run.runId);
      vm = await deps.start(run.runId, seconds);
      const running = await deps.move(run.runId, ['STARTING'], 'RUNNING', vm);
      if (!running) {
        await deps.stop(vm.microvmId);

        return reply(CONFLICT, { runId: run.runId, state: 'CANCELLED' });
      }

      const status = await deps.send(vm, job(run, credentials));
      if (status !== ACCEPTED) throw new Error(`the tool server answered ${status}`);

      return reply(ACCEPTED, { runId: run.runId, state: 'RUNNING', deadline: run.deadline });
    } catch (error) {
      const result = String(error).slice(0, MAX_ERROR_CHARS);
      console.error(JSON.stringify({ message: 'Run failed to start', runId: run.runId, result }));
      await deps.move(run.runId, ['STARTING', 'RUNNING'], 'FAILED', { result });
      if (vm) await deps.stop(vm.microvmId);

      return reply(BAD_GATEWAY, { runId: run.runId, state: 'FAILED' });
    }
  };

  const finish = async (run: Run, outcome: Outcome, result?: string): Promise<RunState> => {
    const state = outcome === 'ok' ? 'FINISHED' : 'FAILED';
    const moved = await deps.move(run.runId, ['RUNNING'], state, { result });
    if (moved && run.microvmId) await deps.stop(run.microvmId);

    return moved ? state : run.state;
  };

  const read = async (runId: string): Promise<Reply> => {
    const run = await deps.load(runId);
    if (!run) return reply(NOT_FOUND, { error: 'run not found' });

    const events = await deps.events(runId);
    const reported = events.find((event) => event.seq === RESULT_SEQ);
    const running = run.state === 'RUNNING';
    const expired = running && !reported && deps.now() > run.deadline;
    const ending: Pick<Step, 'outcome' | 'detail'> | undefined = expired ? { outcome: 'error', detail: TIME_LIMIT_REACHED } : reported;
    const state = running && ending ? await finish(run, ending.outcome, ending.detail) : run.state;
    const audit = events.filter((event) => event !== reported);

    return reply(OK, { runId, state, microvmId: run.microvmId, deadline: run.deadline, result: ending?.detail ?? run.result, audit });
  };

  const create = async (raw: string): Promise<Reply> => {
    const body = parse(raw);
    if (!body) return reply(BAD_REQUEST, { error: 'body is not JSON' });

    const runId = body.runId ?? randomUUID();
    const tool = TOOL_NAMES.find((name) => name === body.tool);
    const url = body.args?.url ?? '';
    const seconds = body.timeLimitSeconds ?? DEFAULT_SECONDS;
    const validId = typeof runId === 'string' && RUN_ID.test(runId);
    const validUrl = typeof url === 'string' && isDomainUrl(url);
    const validSeconds = Number.isInteger(seconds) && seconds >= MIN_SECONDS && seconds <= MAX_SECONDS;
    if (!validId) return reply(BAD_REQUEST, { error: 'runId must be 1 to 64 letters, digits, - or _' });
    if (!tool) return reply(BAD_REQUEST, { error: `tool must be one of ${TOOL_NAMES.join(', ')}` });
    if (!validUrl) return reply(BAD_REQUEST, { error: 'args.url must be an https URL with a domain name' });
    if (!validSeconds) return reply(BAD_REQUEST, { error: `timeLimitSeconds must be ${MIN_SECONDS} to ${MAX_SECONDS}` });

    const run: Run = { runId, state: 'STARTING', tool, args: { url }, deadline: deps.now() + seconds };
    const created = await deps.create(run);
    if (!created) return read(runId);

    return launch(run, seconds);
  };

  const cancel = async (runId: string): Promise<Reply> => {
    const run = await deps.load(runId);
    if (!run) return reply(NOT_FOUND, { error: 'run not found' });
    if (run.state === 'CANCELLED') return reply(OK, { runId, state: 'CANCELLED' });

    const cancelled = await deps.move(runId, ['STARTING', 'RUNNING'], 'CANCELLED');
    if (!cancelled) return reply(CONFLICT, { runId, error: `run is ${run.state}` });

    const latest = await deps.load(runId);
    if (latest?.microvmId) await deps.stop(latest.microvmId);

    return reply(OK, { runId, state: 'CANCELLED' });
  };

  const routes: Record<string, (runId: string, body: string) => Promise<Reply>> = {
    'POST /runs': (_runId, body) => create(body),
    'GET /runs/{runId}': (runId) => read(runId),
    'POST /runs/{runId}/cancel': (runId) => cancel(runId)
  };

  return async (request: Request): Promise<Reply> => {
    const match = RUNS_PATH.exec(request.path);
    const [, runId = '', action = ''] = match ?? [];
    const route = match ? routes[`${request.method} /runs${runId && '/{runId}'}${action}`] : undefined;
    if (!route) return reply(NOT_FOUND, { error: 'not found' });

    return route(runId, request.body);
  };
};
