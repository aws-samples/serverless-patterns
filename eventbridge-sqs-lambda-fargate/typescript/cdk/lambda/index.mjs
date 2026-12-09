// The short-job consumer.
//
// Amazon SQS delivers batches of up to ten messages. Each message body is the
// EventBridge event that the rule matched, so the job itself is in
// `body.detail`.
//
// The handler returns a partial batch response: the identifiers of the messages
// that failed. Because the event source mapping sets ReportBatchItemFailures,
// Amazon SQS makes only those messages visible again and deletes the rest. A
// handler that threw instead would send the whole batch back, and every message
// that had already succeeded would be processed a second time.

const SIZE_SPLIT_BYTES = Number(process.env.SIZE_SPLIT_BYTES);

/**
 * Stands in for the real work. Replace this with the job your own consumer
 * runs: a thumbnail, a webhook delivery, a short report.
 *
 * It rejects a job larger than the split as a safety net. The EventBridge rule
 * should never route one here, so if this throws, the rule and this function
 * disagree about the boundary and the message belongs in the dead-letter queue.
 */
const runShortJob = async (job) => {
  if (Number.isFinite(SIZE_SPLIT_BYTES) && job.sizeBytes > SIZE_SPLIT_BYTES) {
    throw new Error(
      `job ${job.jobId} is ${job.sizeBytes} bytes, over the ${SIZE_SPLIT_BYTES} byte split: it should have been routed to AWS Fargate`
    );
  }

  console.log(
    JSON.stringify({
      message: 'processed short job on AWS Lambda',
      jobId: job.jobId,
      sizeBytes: job.sizeBytes,
    })
  );
};

export const handler = async (event) => {
  const batchItemFailures = [];

  for (const record of event.Records) {
    try {
      // EventBridge delivers the whole event as the message body.
      const { detail } = JSON.parse(record.body);
      await runShortJob(detail);
    } catch (error) {
      console.error(
        JSON.stringify({
          message: 'short job failed',
          messageId: record.messageId,
          error: error.message,
        })
      );
      // Report only this message. Everything else in the batch still succeeds.
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
};
