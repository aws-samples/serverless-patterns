// The oversize-job consumer.
//
// This runs as an AWS Fargate task, not an AWS Lambda function, because the
// jobs routed here are the ones Lambda can't take: files too large to hold in
// memory or in `/tmp`, and jobs that run past Lambda's 1,800-second ceiling. A
// task has no such deadline, so it polls its queue in a loop instead of being
// invoked per batch.
//
// There is no event source mapping for Amazon ECS, so the loop below does the
// work that Lambda's poller would otherwise do: long-poll, process, delete.

import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';

const QUEUE_URL = process.env.QUEUE_URL;

if (!QUEUE_URL) {
  console.error('QUEUE_URL is not set');
  process.exit(1);
}

const sqs = new SQSClient({});

// Amazon ECS sends SIGTERM before it stops a task, then SIGKILL once the
// container's stop timeout expires. Setting the flag lets the loop finish the
// job in hand and exit rather than dying mid-job.
//
// This is a grace period, not a guarantee: the flag is only read between polls,
// so a job still running when the stop timeout expires is killed and its
// message returns to the queue after the visibility timeout. The service scales
// in on a metric that counts in-flight messages, which is what keeps a running
// job from being stopped in the first place.
let running = true;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    console.log(JSON.stringify({ message: `received ${signal}, draining` }));
    running = false;
  });
}

/**
 * Stands in for the real work. Replace this with the job your own worker runs:
 * transcoding a large video, re-indexing a bulk export, converting a big
 * archive.
 */
const runLargeJob = async (job) => {
  console.log(
    JSON.stringify({
      message: 'processing oversize job on AWS Fargate',
      jobId: job.jobId,
      sizeBytes: job.sizeBytes ?? 'unknown',
    })
  );

  // A real job would stream its input here. The pause stands in for work that
  // would outlast a Lambda invocation.
  await new Promise((resolve) => setTimeout(resolve, 2000));

  console.log(
    JSON.stringify({ message: 'finished oversize job', jobId: job.jobId })
  );
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

while (running) {
  let received;

  try {
    received = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: QUEUE_URL,
        MaxNumberOfMessages: 1,
        // Long polling: wait for a message rather than returning empty straight
        // away, which keeps the request count and the cost down.
        WaitTimeSeconds: 20,
      })
    );
  } catch (error) {
    // A throttle or a transient network error must not end the process. An
    // unhandled rejection here would exit the task, Amazon ECS would start a
    // replacement, and a sustained error would become a restart loop.
    console.error(
      JSON.stringify({ message: 'receive failed, retrying', error: error.message })
    );
    await sleep(5000);
    continue;
  }

  for (const message of received.Messages ?? []) {
    try {
      // EventBridge delivers the whole event as the message body.
      const { detail } = JSON.parse(message.Body);
      await runLargeJob(detail);

      // Delete only after the job succeeds. If the task dies first, the message
      // becomes visible again once the visibility timeout expires and another
      // task picks it up, so the worker must tolerate seeing a job twice.
      await sqs.send(
        new DeleteMessageCommand({
          QueueUrl: QUEUE_URL,
          ReceiptHandle: message.ReceiptHandle,
        })
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          message: 'oversize job failed',
          messageId: message.MessageId,
          error: error.message,
        })
      );

      // Release the message immediately instead of waiting out the long
      // visibility timeout. Without this, a message that always fails takes
      // maxReceiveCount whole visibility timeouts to reach the dead-letter
      // queue. Failing to release it is not itself fatal, so don't let that
      // error escape the loop.
      try {
        await sqs.send(
          new ChangeMessageVisibilityCommand({
            QueueUrl: QUEUE_URL,
            ReceiptHandle: message.ReceiptHandle,
            VisibilityTimeout: 0,
          })
        );
      } catch (releaseError) {
        console.error(
          JSON.stringify({
            message: 'could not release message',
            messageId: message.MessageId,
            error: releaseError.message,
          })
        );
      }
    }
  }
}

console.log(JSON.stringify({ message: 'worker stopped' }));
