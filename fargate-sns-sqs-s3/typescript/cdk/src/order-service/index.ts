import { randomUUID } from 'node:crypto';
import express from 'express';
import { Application, DomainEvent, EventPublisher } from 'eventing-framework';

const { TOPIC_ARN, BUCKET_NAME } = process.env;
if (!TOPIC_ARN || !BUCKET_NAME) throw new Error('missing environment variables [TOPIC_ARN, BUCKET_NAME]');

const PORT = 8080;

type LineType = { sku: string; description: string; quantity: number; price: number };
type OrderType = { lines: LineType[] };

class OrderPlaced extends DomainEvent {
  constructor(order: OrderType & { id: string }) {
    super('OrderPlaced', { ...order, app: 'order-service', category: 'order' });
  }
}

const app = new Application({
  name: 'order-service',
  environment: 'production',
  topic: { arn: TOPIC_ARN, config: {} },
  storage: { bucket: BUCKET_NAME, config: {} },
});
app.register('OrderPlaced');

const valid = (body: unknown): body is OrderType => {
  const { lines } = (body ?? {}) as Partial<OrderType>;
  if (!Array.isArray(lines) || !lines.length) return false;

  return lines.every((line) => Number.isInteger(line?.quantity) && line.quantity > 0 && Number.isFinite(line.price) && line.price >= 0);
};

const server = express();
server.use(express.json({ limit: '512kb' }));

server.get('/health', (_request, response) => {
  response.json({ status: 'ok' });
});

server.post('/orders', ({ body }, response) => {
  if (!valid(body)) return void response.status(400).json({ error: 'every line needs a positive whole quantity and a price' });

  const id = randomUUID();
  const { lines } = body;

  EventPublisher.emit(new OrderPlaced({ id, lines }));
  response.status(202).json({ id, lines: lines.length });
});

const listener = server.listen(PORT, () => console.log(`[+] listening on port [${PORT}]`));

listener.keepAliveTimeout = 65_000;
listener.headersTimeout = 66_000;

process.on('SIGTERM', () => listener.close());
