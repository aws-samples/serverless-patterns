// Subscribes to one channel of the Events API with an Amazon Cognito ID token and prints every frame.
// Usage: ID_TOKEN=<token> node scripts/subscribe.mjs <HttpEndpoint> <RealtimeEndpoint> <channel> [seconds]
const [httpEndpoint, realtimeEndpoint, channel, seconds = '30'] = process.argv.slice(2);
const token = process.env.ID_TOKEN;
if (!token || !channel) {
  console.error('Usage: ID_TOKEN=<token> node scripts/subscribe.mjs <HttpEndpoint> <RealtimeEndpoint> <channel> [seconds]');
  process.exit(2);
}

if (typeof WebSocket === 'undefined') {
  console.error('This script needs the built-in WebSocket class: use Node.js 22 or later.');
  process.exit(2);
}

// The authorization object is sent as a base64url "header-" subprotocol and again in the subscribe message.
const authorization = { Authorization: token, host: new URL(httpEndpoint).host };
const header = Buffer.from(JSON.stringify(authorization)).toString('base64url');
const ws = new WebSocket(realtimeEndpoint, ['aws-appsync-event-ws', `header-${header}`]);
let exitCode = 0;

ws.onopen = () => ws.send(JSON.stringify({ type: 'connection_init' }));
ws.onerror = () => { console.error('WebSocket error'); exitCode = 1; };
ws.onclose = (e) => { console.log(`closed (${e.code})`); process.exit(exitCode); };
ws.onmessage = (m) => {
  const frame = JSON.parse(m.data);
  if (frame.type === 'ka') return; // keep-alive
  console.log(JSON.stringify(frame));
  if (frame.type === 'connection_ack') {
    ws.send(JSON.stringify({ type: 'subscribe', id: 'sub-1', channel, authorization }));
  } else if (frame.type === 'subscribe_error' || frame.type === 'connection_error') {
    exitCode = 1;
    ws.close();
  }
};
setTimeout(() => ws.close(), Number(seconds) * 1000);
