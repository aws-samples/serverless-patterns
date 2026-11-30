import { PutRowsCommand, S3TablesClient } from '@aws-sdk/client-s3tables';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const TABLE_ARN = env('TABLE_ARN');
const QUEUE_URL = env('QUEUE_URL');
const s3tables = new S3TablesClient({});
const sqs = new SQSClient({});

interface KinesisEvent { Records: { kinesis: { data: string; sequenceNumber: string; partitionKey: string } }[] }
interface Row { seq: string; key: string; line: string }

// A row that PutRows cannot accept goes to the queue with the reason and its position in the shard.
const quarantine = (seq: string, key: string, data: string, error: string) => {
  console.warn(JSON.stringify({ message: 'quarantined', sequenceNumber: seq, error }));
  return sqs.send(new SendMessageCommand({
    QueueUrl: QUEUE_URL,
    // SQS rejects U+FFFE and U+FFFF, which JSON.stringify leaves as they are: write them as JSON escapes.
    MessageBody: JSON.stringify({ sequenceNumber: seq, partitionKey: key, error, data: data.slice(0, 100_000) })
      .replace(/[\uFFFE\uFFFF]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`),
  }));
};

export const handler = async (event: KinesisEvent, context: { getRemainingTimeInMillis(): number }) => {
  const rows: Row[] = [];
  let done = 0; // rows that are written or quarantined, in shard order
  try {
    for (const { kinesis: k } of event.Records) {
      const text = Buffer.from(k.data, 'base64').toString('utf8');
      try {
        const value = JSON.parse(text);
        if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('the record is not a JSON object');
        // Send the producer's text, not JSON.stringify(value), so that PutRows applies its own number precision
        // and repeated-column checks to what the producer wrote. In valid JSON a raw line break can only sit
        // between tokens, so replacing it with a space keeps the value and makes the record one NDJSON line.
        rows.push({ seq: k.sequenceNumber, key: k.partitionKey, line: text.trim().replace(/\r\n|\r|\n/g, ' ') });
      } catch (err) {
        await quarantine(k.sequenceNumber, k.partitionKey, text, String(err));
      }
    }
    // PutRows rejects the whole request if one row does not match the schema (HTTP 400). Split the chunk
    // until each invalid row stands alone, so that the valid rows of the same batch are still written.
    const write = async (chunk: Row[]): Promise<void> => {
      // Stop before the timeout, so that Lambda retries from the first row that is not written or queued yet.
      if (context.getRemainingTimeInMillis() < 10_000) throw new Error('not enough time left for the next request');
      try {
        await s3tables.send(new PutRowsCommand({
          tableARN: TABLE_ARN,
          payloadFormat: 'JSON',
          payload: Buffer.from(chunk.map((r) => r.line).join('\n')),
        }));
      } catch (err) {
        // Throttling, 5xx, 403 and 409 errors are not row errors: rethrow so that Lambda retries.
        if ((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 400) throw err;
        if (chunk.length === 1) {
          await quarantine(chunk[0].seq, chunk[0].key, chunk[0].line, `${(err as Error).name}: ${(err as Error).message}`);
          done += 1;
        } else {
          await write(chunk.slice(0, Math.ceil(chunk.length / 2)));
          await write(chunk.slice(Math.ceil(chunk.length / 2)));
        }
        return;
      }
      done += chunk.length;
    };
    if (rows.length > 0) await write(rows);
    console.info(JSON.stringify({ message: 'batch written', records: event.Records.length, jsonRows: rows.length }));
    return { batchItemFailures: [] };
  } catch (err) {
    // Rows before this record are already in the table or the queue, so Lambda retries from here.
    const retryFrom = rows[done]?.seq ?? event.Records[0].kinesis.sequenceNumber;
    console.error(JSON.stringify({ message: 'retryable failure', retryFrom, error: String(err) }));
    return { batchItemFailures: [{ itemIdentifier: retryFrom }] };
  }
};
