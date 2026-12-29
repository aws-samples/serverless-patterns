import { AuditEvent, Job, RESULT_SEQ } from '../src/job';
import { OrchestratorDeps, Run, clientToken, createOrchestrator, credentialRequest, sessionPolicy } from '../src/orchestrator';

const NOW = 1000;
const HEX_TOKEN = new RegExp('^[0-9a-f]{32}$');
const CREDENTIALS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-example', sessionToken: 'token-example' };
const START = { runId: 'run1', tool: 'http_get', args: { url: 'https://example.com' }, timeLimitSeconds: 120 };

interface Options {
  startFails?: boolean;
  vmStatus?: number;
  onStart?: (runs: Map<string, Run>) => void;
  clock?: { now: number };
}

const setup = (options: Options = {}) => {
  const runs = new Map<string, Run>();
  const audit: AuditEvent[] = [];
  const calls: string[] = [];
  const jobs: Job[] = [];
  const deps: OrchestratorDeps = {
    create: async (run) => {
      const exists = runs.has(run.runId);
      if (!exists) runs.set(run.runId, run);

      return !exists;
    },
    load: async (runId) => runs.get(runId),
    move: async (runId, from, to, fields = {}) => {
      const run = runs.get(runId);
      const allowed = run !== undefined && from.includes(run.state);
      if (allowed) runs.set(runId, { ...run, ...fields, state: to });

      return allowed;
    },
    events: async (runId) => audit.filter((event) => event.runId === runId),
    mint: async () => CREDENTIALS,
    start: async (runId, seconds) => {
      calls.push(`start ${runId} ${seconds}`);
      if (options.startFails) throw new Error('no capacity');

      options.onStart?.(runs);

      return { microvmId: `vm-${runId}`, endpoint: 'vm.example' };
    },
    send: async (_vm, job) => {
      jobs.push(job);

      return options.vmStatus ?? 202;
    },
    stop: async (microvmId) => {
      calls.push(`stop ${microvmId}`);
    },
    auditTable: 'audit',
    region: 'us-east-1',
    now: () => options.clock?.now ?? NOW
  };
  const handle = createOrchestrator(deps);
  const call = async (method: string, path: string, body: object | string = '') => {
    const reply = await handle({ method, path, body: typeof body === 'string' ? body : JSON.stringify(body) });

    return { status: reply.statusCode, body: JSON.parse(reply.body) };
  };
  const event = (seq: string, outcome: AuditEvent['outcome'], detail?: string): void => {
    audit.push({ runId: 'run1', seq, action: 'http_get', target: START.args.url, outcome, at: NOW, detail });
  };

  return { runs, calls, jobs, call, event };
};

test('a run starts one MicroVM with its time limit and hands the tool call over with run-scoped credentials', async () => {
  const sandbox = setup();

  expect(await sandbox.call('POST', '/runs', START)).toEqual({ status: 202, body: { runId: 'run1', state: 'RUNNING', deadline: NOW + 120 } });
  expect(sandbox.calls).toEqual(['start run1 120']);
  expect(sandbox.jobs).toEqual([{ runId: 'run1', tool: 'http_get', args: START.args, deadline: NOW + 120, auditTable: 'audit', region: 'us-east-1', credentials: CREDENTIALS }]);
  expect(sandbox.runs.get('run1')).toMatchObject({ state: 'RUNNING', microvmId: 'vm-run1' });
  expect(JSON.stringify([...sandbox.runs.values()])).not.toContain(CREDENTIALS.secretAccessKey);
});

test('the session policy allows one write action on the audit table, for this run only, through the audit endpoint', () => {
  expect(JSON.parse(sessionPolicy('arn:aws:dynamodb:us-east-1:111111111111:table/audit', 'run1', 'vpce-0123'))).toEqual({
    Version: '2012-10-17',
    Statement: [{
      Effect: 'Allow',
      Action: 'dynamodb:PutItem',
      Resource: 'arn:aws:dynamodb:us-east-1:111111111111:table/audit',
      Condition: {
        'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['run1'] },
        Null: { 'dynamodb:LeadingKeys': 'false' },
        StringEquals: { 'aws:SourceVpce': 'vpce-0123' }
      }
    }]
  });
});

test('each run asks STS for its own 15-minute session', () => {
  const request = credentialRequest('arn:aws:iam::111111111111:role/tool', 'arn:aws:dynamodb:us-east-1:111111111111:table/audit', 'run1', 'vpce-0123');

  expect(request).toMatchObject({ RoleArn: 'arn:aws:iam::111111111111:role/tool', RoleSessionName: 'run-run1', DurationSeconds: 900 });
  expect(request.Policy).toBe(sessionPolicy('arn:aws:dynamodb:us-east-1:111111111111:table/audit', 'run1', 'vpce-0123'));
  expect(credentialRequest('role', 'table', 'x'.repeat(64), 'vpce').RoleSessionName).toHaveLength(64);
});

test('the same run ID again reports the run and starts nothing', async () => {
  const sandbox = setup();
  await sandbox.call('POST', '/runs', START);

  expect(await sandbox.call('POST', '/runs', START)).toMatchObject({ status: 200, body: { state: 'RUNNING' } });
  expect(sandbox.calls).toEqual(['start run1 120']);
});

test.each([
  ['an unknown tool', { ...START, tool: 'shell' }],
  ['a bad run ID', { ...START, runId: '../x' }],
  ['a plain HTTP URL', { ...START, args: { url: 'http://example.com' } }],
  ['an IP address, which skips the DNS allowlist', { ...START, args: { url: 'https://93.184.215.14/' } }],
  ['an IPv6 address', { ...START, args: { url: 'https://[2606:2800:21f:cb07:6820:80da:af6b:8b2c]/' } }],
  ['a time limit under 30 seconds', { ...START, timeLimitSeconds: 5 }],
  ['a time limit over 900 seconds', { ...START, timeLimitSeconds: 901 }]
])('%s is refused before anything starts', async (_name, body) => {
  const sandbox = setup();

  expect((await sandbox.call('POST', '/runs', body)).status).toBe(400);
  expect(sandbox.runs.size + sandbox.calls.length).toBe(0);
});

test('a body that is not JSON is refused, and an unknown route is not found', async () => {
  const sandbox = setup();

  expect((await sandbox.call('POST', '/runs', 'not json')).status).toBe(400);
  expect((await sandbox.call('POST', '/runs/run1/start')).status).toBe(404);
  expect((await sandbox.call('DELETE', '/runs')).status).toBe(404);
  expect((await sandbox.call('POST', '/other')).status).toBe(404);
});

test('a run whose MicroVM cannot start is FAILED', async () => {
  const sandbox = setup({ startFails: true });

  expect((await sandbox.call('POST', '/runs', START)).status).toBe(502);
  expect(sandbox.runs.get('run1')).toMatchObject({ state: 'FAILED', result: 'Error: no capacity' });
});

test('a run whose tool server refuses the call is FAILED and its MicroVM is stopped', async () => {
  const sandbox = setup({ vmStatus: 500 });

  expect((await sandbox.call('POST', '/runs', START)).status).toBe(502);
  expect(sandbox.runs.get('run1')?.state).toBe('FAILED');
  expect(sandbox.calls).toEqual(['start run1 120', 'stop vm-run1']);
});

test('cancel stops the MicroVM, is safe to repeat, and refuses a finished or unknown run', async () => {
  const sandbox = setup();
  await sandbox.call('POST', '/runs', START);

  expect(await sandbox.call('POST', '/runs/run1/cancel')).toEqual({ status: 200, body: { runId: 'run1', state: 'CANCELLED' } });
  expect((await sandbox.call('POST', '/runs/run1/cancel')).status).toBe(200);
  expect(sandbox.calls).toEqual(['start run1 120', 'stop vm-run1']);
  sandbox.runs.set('done', { runId: 'done', state: 'FINISHED', tool: 'http_get', args: START.args, deadline: NOW });
  expect((await sandbox.call('POST', '/runs/done/cancel')).status).toBe(409);
  expect((await sandbox.call('POST', '/runs/missing/cancel')).status).toBe(404);
});

test('a run that has not started its MicroVM can be cancelled', async () => {
  const sandbox = setup();
  sandbox.runs.set('run1', { runId: 'run1', state: 'STARTING', tool: 'http_get', args: START.args, deadline: NOW + 120 });

  expect(await sandbox.call('POST', '/runs/run1/cancel')).toEqual({ status: 200, body: { runId: 'run1', state: 'CANCELLED' } });
  expect(sandbox.calls).toEqual([]);
});

test('a cancel that read the run before its MicroVM started still stops that MicroVM', async () => {
  const sandbox = setup();
  sandbox.runs.set('run1', { runId: 'run1', state: 'STARTING', tool: 'http_get', args: START.args, deadline: NOW + 120 });
  const cancel = sandbox.call('POST', '/runs/run1/cancel');
  sandbox.runs.set('run1', { runId: 'run1', state: 'RUNNING', tool: 'http_get', args: START.args, deadline: NOW + 120, microvmId: 'vm-run1' });

  expect((await cancel).body.state).toBe('CANCELLED');
  expect(sandbox.calls).toEqual(['stop vm-run1']);
});

test('a running run with no result after its deadline is FAILED and its MicroVM is stopped', async () => {
  const clock = { now: NOW };
  const sandbox = setup({ clock });
  await sandbox.call('POST', '/runs', START);
  clock.now = NOW + 121;

  expect((await sandbox.call('GET', '/runs/run1')).body).toMatchObject({ state: 'FAILED', result: 'time limit reached' });
  expect(sandbox.calls).toEqual(['start run1 120', 'stop vm-run1']);
});

test('a run cancelled while its MicroVM starts gets that MicroVM stopped, and the tool call is never sent', async () => {
  const cancel = (runs: Map<string, Run>): void => {
    const run = runs.get('run1');
    if (run) runs.set('run1', { ...run, state: 'CANCELLED' });
  };
  const sandbox = setup({ onStart: cancel });

  expect(await sandbox.call('POST', '/runs', START)).toEqual({ status: 409, body: { runId: 'run1', state: 'CANCELLED' } });
  expect(sandbox.calls).toEqual(['start run1 120', 'stop vm-run1']);
  expect(sandbox.jobs).toEqual([]);
});

test('reading a run shows its audit events, and the result event finishes the run and stops its MicroVM', async () => {
  const sandbox = setup();
  await sandbox.call('POST', '/runs', START);
  sandbox.event('e-0001', 'attempt');

  expect(await sandbox.call('GET', '/runs/run1')).toMatchObject({ status: 200, body: { state: 'RUNNING', audit: [{ seq: 'e-0001', outcome: 'attempt' }] } });

  sandbox.event('e-0002', 'ok', 'status 200');
  sandbox.event(RESULT_SEQ, 'ok', 'status 200');
  const { body } = await sandbox.call('GET', '/runs/run1');

  expect(body).toMatchObject({ state: 'FINISHED', result: 'status 200' });
  expect(body.audit).toHaveLength(2);
  expect(sandbox.calls).toEqual(['start run1 120', 'stop vm-run1']);
  expect((await sandbox.call('GET', '/runs/missing')).status).toBe(404);
});

test('a failed result event marks the run FAILED', async () => {
  const sandbox = setup();
  await sandbox.call('POST', '/runs', START);
  sandbox.event(RESULT_SEQ, 'error', 'fetch failed');

  expect((await sandbox.call('GET', '/runs/run1')).body).toMatchObject({ state: 'FAILED', result: 'fetch failed' });
});

describe('clientToken', () => {
  const STACK = ['arn:image-1', 'arn:ingress', 'arn:egress-1'];

  test('a retry of the same run on the same stack sends the same token', () => {
    expect(clientToken(STACK, 'run1')).toBe(clientToken([...STACK], 'run1'));
  });

  test.each([
    ['run ID', STACK, 'run2'],
    ['image', ['arn:image-2', STACK[1], STACK[2]], 'run1'],
    ['network connector', [STACK[0], STACK[1], 'arn:egress-2'], 'run1']
  ])('a different %s sends a different token', (_name, stack, runId) => {
    expect(clientToken(stack, runId)).not.toBe(clientToken(STACK, 'run1'));
  });

  test('the token is 32 letters and digits', () => {
    expect(clientToken(STACK, 'a-b_C')).toMatch(HEX_TOKEN);
  });
});
