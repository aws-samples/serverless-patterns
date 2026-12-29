/**
 * Run the legacy poller against a mocked table and check that every write moves
 * expires_at three days ahead, so a job the poller still owns does not expire.
 */

import { DynamoDBDocumentClient, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';

process.env.JOBS_TABLE = 'jobs';

const { handler } = await import('../before/worker');

const ddb = mockClient(DynamoDBDocumentClient);

describe('before: poller', () => {
  it('moves expires_at three days ahead on every write', async () => {
    ddb.on(ScanCommand).resolves({ Items: [{ job_id: 'j1', status: 'PENDING', payload: { input: 'x' } }] });
    ddb.on(UpdateCommand).resolves({});

    expect(await handler()).toEqual({ processed: 1 });
    const writes = ddb.commandCalls(UpdateCommand).map((call) => call.args[0].input);
    expect(writes).toHaveLength(5);
    writes.forEach(({ ExpressionAttributeNames = {}, ExpressionAttributeValues = {} }) => {
      const alias = Object.keys(ExpressionAttributeNames).find((name) => ExpressionAttributeNames[name] === 'expires_at') ?? '';
      expect(ExpressionAttributeValues[alias.replace('#f', ':v')]).toBeGreaterThanOrEqual(
        Math.floor(Date.now() / 1000) + 3 * 24 * 60 * 60 - 60,
      );
    });
  });
});
