// Plain HTTP to the bench's own loopback server: every request goes to 127.0.0.1:<port> with the Host
// header of the URL, so `<site>.live.localhost` and the public origin share one published port.
import http from 'node:http';

const DEFAULT_TIMEOUT_MS = 60_000;

/** Options of one request on 127.0.0.1:<port> for `url`. */
function requestOptions(port, url, method, headers) {
  const target = new URL(url);
  return {
    host: '127.0.0.1',
    port,
    method,
    path: `${target.pathname}${target.search}`,
    headers: { host: target.host, ...headers },
  };
}

/**
 * One request: { status, headers, body, ttfbMs, totalMs, bytes }. Times are measured from the call:
 * `ttfbMs` when the status line arrived, `totalMs` when the last byte did.
 */
export function request(port, url, { method = 'GET', headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const req = http.request(requestOptions(port, url, method, headers), (res) => {
      const ttfbMs = performance.now() - started;
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const bytes = Buffer.concat(chunks);
        const totalMs = performance.now() - started;
        resolve({ status: res.statusCode, headers: res.headers, body: bytes, ttfbMs, totalMs, bytes: bytes.length });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout after ${timeoutMs} ms: ${method} ${url}`)));
    req.on('error', reject);
    req.end(body);
  });
}

/** The request's answer body as text. */
export const textOf = (response) => response.body.toString('utf8');

/** The `name=value` parts of the answer's Set-Cookie headers. */
export const cookiesOf = (response) => (response.headers['set-cookie'] ?? []).map((cookie) => cookie.split(';')[0]);
