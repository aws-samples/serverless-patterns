import { Application } from 'eventing-framework';

const { QUEUE_URL, BUCKET_NAME } = process.env;
if (!QUEUE_URL || !BUCKET_NAME) throw new Error('missing environment variables [QUEUE_URL, BUCKET_NAME]');

type EventsType = {
  OrderPlaced: { id: string; lines: { quantity: number; price: number }[] };
};

const app = new Application<EventsType>({
  name: 'notification-service',
  environment: 'production',
  queue: {
    url: QUEUE_URL,
    config: {},
    params: { MaxNumberOfMessages: 10, WaitTimeSeconds: 20 },
  },
  storage: { bucket: BUCKET_NAME, config: {} },
  scheduler: { interval: 1000 },
});

app.on('OrderPlaced', ({ id, lines }) => {
  const total = lines.reduce((sum, { quantity, price }) => sum + quantity * price, 0);
  console.log(`[+] order [${id}] placed with [${lines.length}] lines, total [${total.toFixed(2)}]`);
});

await app.start();
console.log('[~] polling for [OrderPlaced] events');

process.on('SIGTERM', () => void app.stop());
