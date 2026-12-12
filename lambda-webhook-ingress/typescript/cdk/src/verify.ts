import { createHmac, timingSafeEqual } from 'crypto';

export const BAD_REQUEST = 400;
export const UNAUTHORIZED = 401;
const STRIPE_TOLERANCE_SECONDS = 300;
const HEX_SHA256 = /^[0-9a-f]{64}$/;
const UNIX_SECONDS = /^[0-9]{1,12}$/;
const DELIVERY_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SHA256_PREFIX = 'sha256=';

export interface Request {
  body: Buffer;
  headers: Record<string, string | undefined>;
  secret: string;
  now: number;
}

export interface Accepted {
  deliveryId: string;
}

export interface Rejected {
  status: typeof BAD_REQUEST | typeof UNAUTHORIZED;
  reason: string;
}

export type Verdict = Accepted | Rejected;

export const sign = (secret: string, ...parts: (Buffer | string)[]): string => parts.reduce((hmac, part) => hmac.update(part), createHmac('sha256', secret)).digest('hex');

const reject = (status: Rejected['status'], reason: string): Rejected => ({ status, reason });

const matches = (candidate: string, expected: string): boolean => HEX_SHA256.test(candidate) && timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(expected, 'hex'));

const eventId = (body: Buffer): string | undefined => {
  try {
    const { id } = JSON.parse(body.toString('utf8'));
    const valid = typeof id === 'string' && DELIVERY_ID.test(id);

    return valid ? id : undefined;
  } catch {
    return undefined;
  }
};

/** Checks a `t=<seconds>,v1=<hex>` header over `<seconds>.<body>`, then the 5 minute window. */
export const verifyStripe = ({ body, headers, secret, now }: Request): Verdict => {
  const pairs = (headers['stripe-signature'] ?? '').split(',').map((part) => part.split('=', 2));
  const values = (name: string): string[] => pairs.filter(([key]) => key === name).map(([, value]) => value ?? '');
  const timestamp = values('t').at(0) ?? '';
  const timestampValid = UNIX_SECONDS.test(timestamp);
  if (!timestampValid) return reject(UNAUTHORIZED, 'missing or malformed signature');

  const expected = sign(secret, `${timestamp}.`, body);
  const signatureValid = values('v1').some((candidate) => matches(candidate, expected));
  if (!signatureValid) return reject(UNAUTHORIZED, 'signature mismatch');

  const fresh = Math.abs(now - Number(timestamp)) <= STRIPE_TOLERANCE_SECONDS;
  if (!fresh) return reject(UNAUTHORIZED, 'stale timestamp');

  const deliveryId = eventId(body);

  return deliveryId ? { deliveryId } : reject(BAD_REQUEST, 'event id missing or invalid');
};

/** Checks a `sha256=<hex>` header over the body. The signed digest is the delivery ID, because the delivery header is not signed. */
export const verifyGithub = ({ body, headers, secret }: Request): Verdict => {
  const header = headers['x-hub-signature-256'] ?? '';
  const digest = sign(secret, body);
  const signatureValid = header.startsWith(SHA256_PREFIX) && matches(header.slice(SHA256_PREFIX.length), digest);

  return signatureValid ? { deliveryId: digest } : reject(UNAUTHORIZED, 'missing or mismatched signature');
};
