import { CallbackTimeoutError, DurableContext, withDurableExecution } from '@aws/durable-execution-sdk-js';

type Fields = Record<string, string | number>;

interface Event {
  orderId?: string;
  amount?: number;
  customerEmail?: string;
  approvalTimeoutSeconds?: number;
  simulateFailure?: string;
}

interface Call {
  tool: string;
  args: Fields;
  step: string;
  result?: Fields;
}

interface Tool {
  write: boolean;
  run(call: Call, key: string): Promise<Fields>;
  undo?(call: Call, key: string): Promise<void>;
}

interface Approval {
  approved: boolean;
}

interface Result {
  message: string;
  executionName: string;
}

// Stubs with fixed data. Replace each one with a call to your own service, and pass it `key` as the idempotency key.
export const tools: Record<string, Tool> = {
  lookupOrder: { write: false, run: async ({ args }) => ({ orderId: args.orderId, total: args.amount }) },
  lookupCustomer: { write: false, run: async ({ args }) => ({ email: args.email }) },
  refundPayment: {
    write: true,
    run: async ({ args }, key) => ({ refundId: `refund-${key}`, orderId: args.orderId, amount: args.amount }),
    undo: async ({ result }) => console.log(`Cancel ${result?.refundId}`)
  },
  sendEmail: {
    write: true,
    run: async ({ args }, key) => ({ messageId: `msg-${key}`, to: args.to }),
    undo: async ({ result }) => console.log(`Retract ${result?.messageId}`)
  },
  updateLedger: {
    write: true,
    run: async ({ args }, key) => ({ entryId: `entry-${key}`, orderId: args.orderId }),
    undo: async ({ result }) => console.log(`Remove ${result?.entryId}`)
  }
};

// A scripted planner stands in for a model. Replace it with a model call.
const plan = (seen: Record<string, Fields>, event: Event): Pick<Call, 'tool' | 'args'>[] | string => {
  const orderId = event.orderId ?? 'order-1001';
  if (!seen.lookupOrder) return [{ tool: 'lookupOrder', args: { orderId, amount: event.amount ?? 25 } }, { tool: 'lookupCustomer', args: { email: event.customerEmail ?? 'customer@example.com' } }];

  if (!seen.refundPayment) return [{ tool: 'refundPayment', args: { orderId, amount: seen.lookupOrder.total } }, { tool: 'sendEmail', args: { to: seen.lookupCustomer.email } }, { tool: 'updateLedger', args: { orderId } }];

  return `Refund ${seen.refundPayment.refundId} issued and email ${seen.sendEmail.messageId} sent.`;
};

// An answer that is not JSON counts as no approval. Without this the SDK ends the invocation with a deserialization error.
const parseApproval = (text?: string): Approval => {
  try {
    return JSON.parse(text ?? '');
  } catch {
    return { approved: false };
  }
};

export const handler = withDurableExecution(async (event: Event, context: DurableContext): Promise<Result> => {
  const arn = context.executionContext.durableExecutionArn;
  const executionName = arn.split('/durable-execution/')[1]?.split('/')[0] ?? arn;
  const seen: Record<string, Fields> = {};
  const written: Call[] = [];

  // Every tool call is a durable step. Its key, <execution name>#<step name>, is the same on every retry and replay.
  const run = (scope: DurableContext, call: Call): Promise<Fields> => scope.step(call.step, async () => {
    if (event.simulateFailure === call.tool) throw new Error(`${call.tool} failed`);

    return tools[call.tool].run(call, `${executionName}#${call.step}`);
  });

  // Wait with no compute charge. The approver answers with JSON like {"approved":true}. A timeout counts as no approval.
  const askApproval = async (turn: number, writes: Call[]): Promise<boolean> => {
    const answer = await context.waitForCallback<Approval>(`approval-${turn}`, async (callbackId) => {
      context.logger.info(`Waiting for approval of ${writes.map(({ tool }) => tool)}. Callback ID: ${callbackId}`);
    }, { timeout: { seconds: event.approvalTimeoutSeconds ?? 1200 }, serdes: { deserialize: async (text) => parseApproval(text) } }).catch((error) => {
      if (error instanceof CallbackTimeoutError) return { approved: false };

      throw error;
    });

    return answer.approved === true;
  };

  const runWrites = (writes: Call[]): Promise<void> => writes.reduce(async (previous, call) => {
    await previous;
    call.result = await run(context, call);
    seen[call.tool] = call.result;
    written.push(call);
  }, Promise.resolve());

  const undoWrites = (): Promise<void> => [...written].reverse().reduce(async (previous, call) => {
    await previous;
    const undo = context.step(`undo-${call.step}`, async () => tools[call.tool].undo?.(call, `${executionName}#undo-${call.step}`));
    await undo.catch(() => context.logger.error(`Could not undo ${call.tool}`));
  }, Promise.resolve());

  const runTurn = async (turn: number): Promise<Result> => {
    const maxTurns = 5;
    if (turn > maxTurns) throw new Error('The agent did not finish');

    const next = await context.step(`plan-${turn}`, async () => plan(seen, event));
    if (typeof next === 'string') return { message: next, executionName };

    const calls: Call[] = next.map((call, index) => ({ ...call, step: `tool-${turn}-${index}-${call.tool}` }));
    const reads = calls.filter(({ tool }) => !tools[tool].write);
    const writes = calls.filter(({ tool }) => tools[tool].write);
    const batch = await context.parallel(`reads-${turn}`, reads.map((call) => (branch: DurableContext) => run(branch, call)));
    batch.throwIfError();
    reads.forEach(({ tool }, index) => { seen[tool] = batch.getResults()[index]; });
    if (writes.length === 0) return runTurn(turn + 1);

    const approved = await askApproval(turn, writes);
    if (!approved) return { message: 'Refund was not approved. Nothing changed.', executionName };

    await runWrites(writes);

    return runTurn(turn + 1);
  };

  return runTurn(1).catch(async (error) => {
    await undoWrites();

    throw error;
  });
});
