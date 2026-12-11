import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { GetPartCommand, NoSuchPart, NoSuchUpload, S3Client } from '@aws-sdk/client-s3';
import {
  AttributeValue, ConditionalCheckFailedException, DynamoDBClient, PutItemCommand, UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';

const TABLE_NAME = process.env.TABLE_NAME;
if (!TABLE_NAME) throw new Error('TABLE_NAME is not set');

const requestHandler = { connectionTimeout: 5_000, requestTimeout: 30_000 };
const s3 = new S3Client({ maxAttempts: 3, requestHandler });
const ddb = new DynamoDBClient({ maxAttempts: 3, requestHandler });

// The fields this function reads. multipartUploadEventData is a sibling of s3 in the record, not part of s3.object.
interface S3Record {
  eventName: string;
  eventTime: string;
  s3: { bucket: { name: string }; object: { key: string; size?: number; eTag?: string } };
  multipartUploadEventData?: { uploadId: string; partNumber?: number; partSize?: number; partETag?: string };
}

const S = (value: string): AttributeValue => ({ S: value });
const N = (value: number): AttributeValue => ({ N: String(value) });
const log = (message: string, fields: object) => console.info(JSON.stringify({ message, ...fields }));

export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];
  for (const message of event.Records) {
    try {
      // The s3:TestEvent message that Amazon S3 sends when the notification is configured has no Records.
      const records: S3Record[] = JSON.parse(message.body).Records ?? [];
      for (const record of records) await processRecord(record);
    } catch (err) {
      console.error(JSON.stringify({ message: 'failed', messageId: message.messageId, error: String(err) }));
      // Only this message is retried; after five receives SQS moves it to the dead-letter queue.
      batchItemFailures.push({ itemIdentifier: message.messageId });
    }
  }
  return { batchItemFailures };
};

async function processRecord(record: S3Record): Promise<void> {
  const upload = record.multipartUploadEventData;
  if (!upload?.uploadId) return;
  // Object keys in event notifications are URL-encoded.
  const key = decodeURIComponent(record.s3.object.key.replace(/\+/g, ' '));
  if (record.eventName === 'MultipartUpload:PartUploaded') {
    await recordPart(record, upload.uploadId, key);
  } else if (record.eventName === 'ObjectCreated:CompleteMultipartUpload') {
    await closeUpload(record, upload.uploadId, key, 'COMPLETE');
  } else if (record.eventName === 'MultipartUpload:Aborted') {
    await closeUpload(record, upload.uploadId, key, 'ABORTED');
  }
}

async function recordPart(record: S3Record, uploadId: string, key: string): Promise<void> {
  const partNumber = record.multipartUploadEventData?.partNumber ?? 0;
  const partETag = record.multipartUploadEventData?.partETag ?? '';
  let part;
  try {
    part = await s3.send(new GetPartCommand({
      Bucket: record.s3.bucket.name, Key: key, UploadId: uploadId, PartNumber: partNumber, ChecksumMode: 'ENABLED',
    }));
  } catch (err) {
    // The upload was aborted or the part does not exist: a retry cannot succeed, so the record is not retried.
    if (err instanceof NoSuchUpload || err instanceof NoSuchPart) {
      log('skipped', { reason: err.name, uploadId, partNumber });
      return;
    }
    throw err;
  }
  const body = part.Body as Readable;
  // A part number can be uploaded again while the upload is in progress. GetPart returns the latest copy, so an
  // event whose ETag differs describes bytes that no longer exist (the GetPart ETag is quoted, the event ETag is not).
  if (part.ETag?.replace(/"/g, '') !== partETag) {
    body.destroy();
    log('superseded', { uploadId, partNumber, eventETag: partETag, currentETag: part.ETag });
    return;
  }
  // Stream the part through the hash: a part can be up to 5 GiB, so it is never buffered in memory.
  const hash = createHash('sha256');
  for await (const chunk of body) hash.update(chunk);
  const digest = hash.digest();

  const item: Record<string, AttributeValue> = {
    pk: S(uploadId),
    sk: S(`PART#${String(partNumber).padStart(5, '0')}`),
    objectKey: S(key),
    partNumber: N(partNumber),
    partSize: N(part.ContentLength ?? 0),
    partETag: S(partETag),
    sha256Hex: S(digest.toString('hex')),
    uploadStatusAtRead: S(part.MultipartUploadStatus ?? 'UNKNOWN'),
    eventTime: S(record.eventTime),
    processedAt: S(new Date().toISOString()),
  };
  // Present only when the client sent a SHA-256 checksum with UploadPart.
  if (part.ChecksumSHA256) {
    item.s3ChecksumSHA256 = S(part.ChecksumSHA256);
    item.checksumMatch = { BOOL: part.ChecksumSHA256 === digest.toString('base64') };
  }
  // Creates the upload item on the first part; a COMPLETE or ABORTED status is never moved back. It runs before the
  // part write and is safe to repeat, so a message retried after a partial failure still leaves the upload item.
  await ddb.send(new UpdateItemCommand({
    TableName: TABLE_NAME,
    Key: { pk: S(uploadId), sk: S('UPLOAD') },
    UpdateExpression: 'SET objectKey = :key, #status = if_not_exists(#status, :inProgress)',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: { ':key': S(key), ':inProgress': S('IN_PROGRESS') },
  }));
  try {
    // Events are delivered at least once and in any order. Write when the part is new, or when this event is a
    // newer upload of the same part number; a repeated or older event changes nothing.
    await ddb.send(new PutItemCommand({
      TableName: TABLE_NAME,
      Item: item,
      ConditionExpression: 'attribute_not_exists(pk) OR (partETag <> :etag AND eventTime < :eventTime)',
      ExpressionAttributeValues: { ':etag': S(partETag), ':eventTime': S(record.eventTime) },
    }));
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) {
      log('duplicate', { uploadId, partNumber, partETag });
      return;
    }
    throw err;
  }
  log('recorded', { uploadId, partNumber, partETag, uploadStatusAtRead: part.MultipartUploadStatus });
}

async function closeUpload(record: S3Record, uploadId: string, key: string, status: 'COMPLETE' | 'ABORTED'): Promise<void> {
  const values: Record<string, AttributeValue> = {
    ':status': S(status), ':key': S(key), ':closedAt': S(record.eventTime), ':inProgress': S('IN_PROGRESS'),
  };
  let update = 'SET #status = :status, objectKey = :key, closedAt = :closedAt';
  if (status === 'COMPLETE') {
    update += ', objectSize = :size, objectETag = :objectETag';
    values[':size'] = N(record.s3.object.size ?? 0);
    values[':objectETag'] = S(record.s3.object.eTag ?? '');
  }
  try {
    await ddb.send(new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: { pk: S(uploadId), sk: S('UPLOAD') },
      UpdateExpression: update,
      // The completion event can arrive before the last part event, so the upload item may not exist yet.
      ConditionExpression: 'attribute_not_exists(#status) OR #status = :inProgress',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: values,
    }));
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) {
      log('duplicate', { uploadId, status });
      return;
    }
    throw err;
  }
  log('closed', { uploadId, status });
}
