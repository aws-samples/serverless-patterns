import { AuditEvent, Job, RESULT_SEQ } from '../src/job';
import { execute } from '../src/vm/tools';

const NOW = 1000;
const TARGET = 'https://example.com/a';
const JOB: Job = {
  runId: 'run1',
  tool: 'http_get',
  args: { url: TARGET },
  deadline: NOW + 60,
  auditTable: 'audit',
  region: 'us-east-1',
  credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-example', sessionToken: 'token-example' }
};

const run = async (fetch: typeof globalThis.fetch, job: Job = JOB, now: () => number = () => NOW) => {
  const waits: number[] = [];
  const events: AuditEvent[] = [];
  const order: string[] = [];
  const put = async (event: AuditEvent): Promise<void> => {
    events.push(event);
    order.push(event.outcome);
  };
  const tracked: typeof globalThis.fetch = (input, init) => {
    order.push('fetch');

    return fetch(input, init);
  };
  await execute(job, { put, fetch: tracked, now, sleep: async (milliseconds) => { waits.push(milliseconds); } });

  return { events, order, waits, steps: events.map(({ seq, outcome, detail }) => ({ seq, outcome, detail })) };
};

test('http_get writes an attempt event before the call, an outcome after it, and a final result', async () => {
  const { order, steps, events } = await run(async () => new Response('hello'));

  expect(order).toEqual(['attempt', 'fetch', 'ok', 'ok']);
  expect(steps).toEqual([
    { seq: 'e-0001', outcome: 'attempt', detail: undefined },
    { seq: 'e-0002', outcome: 'ok', detail: 'status 200' },
    { seq: RESULT_SEQ, outcome: 'ok', detail: 'status 200' }
  ]);
  expect(events[0]).toMatchObject({ runId: 'run1', action: 'http_get', target: TARGET, at: NOW });
});

test('a failed call is recorded with its cause, and the result is an error', async () => {
  const refused = async (): Promise<Response> => {
    throw new TypeError('fetch failed', { cause: 'getaddrinfo ENODATA example.org' });
  };
  const { steps } = await run(refused);

  expect(steps).toEqual([
    { seq: 'e-0001', outcome: 'attempt', detail: undefined },
    { seq: 'e-0002', outcome: 'error', detail: 'fetch failed: getaddrinfo ENODATA example.org' },
    { seq: RESULT_SEQ, outcome: 'error', detail: 'Error: fetch failed: getaddrinfo ENODATA example.org' }
  ]);
});

test('an error status is recorded as an error, and the result is an error', async () => {
  const { steps } = await run(async () => new Response('busy', { status: 503 }));

  expect(steps.map(({ outcome, detail }) => `${outcome} ${detail}`)).toEqual(['attempt undefined', 'error status 503', 'error Error: status 503']);
});

test('no tool runs after the deadline', async () => {
  const { order, steps } = await run(async () => new Response('hello'), { ...JOB, deadline: NOW });

  expect(order).toEqual(['error']);
  expect(steps).toEqual([{ seq: RESULT_SEQ, outcome: 'error', detail: 'Error: time limit reached' }]);
});

const connectTimeout = (): TypeError => {
  const cause = Object.assign(new Error('Connect Timeout Error (attempted addresses: 104.20.23.154:443, timeout: 10000ms)'), { code: 'UND_ERR_CONNECT_TIMEOUT' });

  return new TypeError('fetch failed', { cause });
};

const failTimes = (count: number, failure: () => Error): typeof globalThis.fetch => {
  const calls = { count: 0 };

  return async () => {
    calls.count += 1;
    if (calls.count <= count) throw failure();

    return new Response('hello');
  };
};

const CONNECT_DETAIL = 'fetch failed: Error: Connect Timeout Error (attempted addresses: 104.20.23.154:443, timeout: 10000ms)';

test('a connect timeout is retried, and every attempt is audited', async () => {
  const { order, steps, waits } = await run(failTimes(1, connectTimeout));

  expect(order).toEqual(['attempt', 'fetch', 'error', 'attempt', 'fetch', 'ok', 'ok']);
  expect(steps).toEqual([
    { seq: 'e-0001', outcome: 'attempt', detail: undefined },
    { seq: 'e-0002', outcome: 'error', detail: CONNECT_DETAIL },
    { seq: 'e-0003', outcome: 'attempt', detail: undefined },
    { seq: 'e-0004', outcome: 'ok', detail: 'status 200' },
    { seq: RESULT_SEQ, outcome: 'ok', detail: 'status 200' }
  ]);
  expect(waits).toEqual([1000]);
});

test('connection errors stop after two retries', async () => {
  const { steps, waits } = await run(failTimes(3, connectTimeout));

  expect(steps.map(({ outcome }) => outcome)).toEqual(['attempt', 'error', 'attempt', 'error', 'attempt', 'error', 'error']);
  expect(waits).toEqual([1000, 2000]);
});

test.each(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT'])('%s is retried', async (code) => {
  const { waits } = await run(failTimes(1, () => new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) })));

  expect(waits).toEqual([1000]);
});

test.each(['ENOTFOUND', 'ENODATA'])('a DNS failure (%s) is not retried', async (code) => {
  const { order, waits } = await run(failTimes(1, () => new TypeError('fetch failed', { cause: Object.assign(new Error(`getaddrinfo ${code} example.org`), { code }) })));

  expect(order).toEqual(['attempt', 'fetch', 'error', 'error']);
  expect(waits).toEqual([]);
});

test('an error status is not retried', async () => {
  const { order, waits } = await run(async () => new Response('busy', { status: 503 }));

  expect(order).toEqual(['attempt', 'fetch', 'error', 'error']);
  expect(waits).toEqual([]);
});

test('no retry runs past the deadline', async () => {
  const { order, waits } = await run(failTimes(1, connectTimeout), { ...JOB, deadline: NOW + 1 });

  expect(order.filter((outcome) => outcome === 'attempt')).toHaveLength(1);
  expect(waits).toEqual([]);
});
