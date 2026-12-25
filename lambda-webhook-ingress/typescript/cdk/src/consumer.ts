import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { Delivery } from './ingress';

export type StoredDelivery = Pick<Delivery, 'deliveryKey' | 'rawBody'>;

export interface ConsumerDeps {
  load: (deliveryKey: string) => Promise<StoredDelivery | undefined>;
  handle: (delivery: StoredDelivery) => Promise<void>;
  markProcessed: (deliveryKey: string) => Promise<void>;
}

/** Replace this with your own logic. It throws on a body that is not JSON, so that message is retried and then moves to the dead-letter queue. */
export const handleDelivery = async (delivery: StoredDelivery): Promise<void> => {
  JSON.parse(delivery.rawBody);
  console.info(JSON.stringify({ message: 'Handled delivery', deliveryKey: delivery.deliveryKey, bytes: delivery.rawBody.length }));
};

/** Builds the queue consumer. A message can arrive twice, and replay sends one on purpose, so `handle` must be safe to run twice. */
export const createConsumer = (deps: ConsumerDeps) => async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const outcomes = await Promise.allSettled(event.Records.map(async (record) => {
    const deliveryKey: string = JSON.parse(record.body).deliveryKey;
    const delivery = await deps.load(deliveryKey);
    if (!delivery) throw new Error(`No stored delivery ${deliveryKey}`);

    await deps.handle(delivery);
    await deps.markProcessed(deliveryKey);
  }));
  const failures = event.Records.filter((_record, index) => outcomes[index]?.status === 'rejected');
  failures.forEach((record) => console.error(JSON.stringify({ message: 'Delivery failed, will retry', messageId: record.messageId })));

  return { batchItemFailures: failures.map((record) => ({ itemIdentifier: record.messageId })) };
};
