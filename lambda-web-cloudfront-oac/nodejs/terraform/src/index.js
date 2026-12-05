const http = require('node:http');
const { randomUUID } = require('node:crypto');

const address = process.env.AWS_LAMBDA_HTTP_ENDPOINT || '127.0.0.1:3000';
const [host, port] = address.split(':');

const server = http.createServer((request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  let status = 200;
  let cacheControl = 'no-store';
  let body;

  if (path === '/whoami') {
    body = {
      viaCloudFront: Boolean(request.headers['x-amz-cf-id']),
      authorizationHeaderPresent: Boolean(request.headers.authorization),
      requestId: randomUUID(),
    };
  } else if (path === '/' || path === '/cached') {
    cacheControl = 'public, max-age=60';
    body = { message: 'Hello from Lambda Web Functions', requestId: randomUUID() };
  } else {
    status = 404;
    body = { error: 'Not found' };
  }

  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': cacheControl,
  });
  response.end(JSON.stringify(body));
});

server.listen(Number(port), host);
process.on('SIGTERM', () => server.close());
