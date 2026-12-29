import { AuditEvent, Job, RESULT_SEQ, Step, ToolArgs, ToolName } from '../job';

const SECONDS = 1000;
const MAX_FETCH_SECONDS = 30;
const SEQ_DIGITS = 4;
const MAX_RETRIES = 2;
const BACKOFF_MILLISECONDS = 1000;
const CONNECTION_ERROR_CODES = ['UND_ERR_CONNECT_TIMEOUT', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT'];

export interface ExecuteDeps {
  put: (event: AuditEvent) => Promise<void>;
  fetch: typeof fetch;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
}

interface ToolContext {
  args: ToolArgs;
  deadline: number;
  record: (step: Step) => Promise<void>;
  fetch: typeof fetch;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
}

const describe = (error: Error): string => [error.message, error.cause].filter(Boolean).join(': ');

const failedToConnect = ({ cause }: Error): boolean => cause instanceof Error && 'code' in cause && CONNECTION_ERROR_CODES.includes(String(cause.code));

const httpGet = async (context: ToolContext, retries = 0): Promise<string> => {
  const { args, deadline, record, fetch, now, sleep } = context;
  const step = { action: 'http_get', target: args.url };
  const signal = AbortSignal.timeout(Math.min(deadline - now(), MAX_FETCH_SECONDS) * SECONDS);
  await record({ ...step, outcome: 'attempt' });
  const result = await fetch(args.url, { redirect: 'error', signal }).then(
    (response) => ({ response, error: undefined }),
    (error) => ({ response: undefined, error: error instanceof Error ? error : new Error(String(error)) })
  );
  if (result.error) {
    const detail = describe(result.error);
    const backoff = BACKOFF_MILLISECONDS * (retries + 1);
    const retry = retries < MAX_RETRIES && failedToConnect(result.error) && now() + backoff / SECONDS < deadline;
    await record({ ...step, outcome: 'error', detail });
    if (!retry) throw new Error(detail);

    await sleep(backoff);

    return httpGet(context, retries + 1);
  }
  const detail = `status ${result.response.status}`;
  await record({ ...step, outcome: result.response.ok ? 'ok' : 'error', detail });
  if (!result.response.ok) throw new Error(detail);

  return detail;
};

const TOOLS: Record<ToolName, (context: ToolContext) => Promise<string>> = { http_get: httpGet };

/**
 * Runs the job's tool before its deadline. Writes an attempt event before each side effect, an outcome event after it, and a final result event.
 */
export const execute = async (job: Job, { put, fetch, now, sleep }: ExecuteDeps): Promise<void> => {
  let count = 0;
  const event = (seq: string, step: Step): AuditEvent => ({ runId: job.runId, seq, at: now(), ...step });
  const record = async (step: Step): Promise<void> => {
    count += 1;
    await put(event(`e-${String(count).padStart(SEQ_DIGITS, '0')}`, step));
  };
  const run = async (): Promise<string> => {
    const expired = now() >= job.deadline;
    if (expired) throw new Error('time limit reached');

    return TOOLS[job.tool]({ args: job.args, deadline: job.deadline, record, fetch, now, sleep });
  };
  const result = await run().then(
    (detail): Step => ({ action: 'result', target: job.tool, outcome: 'ok', detail }),
    (error): Step => ({ action: 'result', target: job.tool, outcome: 'error', detail: String(error) })
  );
  await put(event(RESULT_SEQ, result));
};
