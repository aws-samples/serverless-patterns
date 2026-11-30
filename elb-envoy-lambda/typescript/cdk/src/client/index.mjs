// Test helper only. The proxy is internal, so its DNS name resolves to private IP addresses in the VPC.
// This function runs in the VPC and sends one HTTP GET to the proxy.
const PROXY_DNS = process.env.PROXY_DNS;
if (!PROXY_DNS) throw new Error('PROXY_DNS is not set');

export const handler = async (event) => {
  const path = typeof event?.path === 'string' && event.path.startsWith('/') ? event.path : '/';
  try {
    const res = await fetch(`http://${PROXY_DNS}${path}`, { signal: AbortSignal.timeout(10000) });
    return { status: res.status, errorType: res.headers.get('x-amzn-errortype'), body: await res.text() };
  } catch (err) {
    console.error('Request to the proxy failed', err);
    throw err;
  }
};
