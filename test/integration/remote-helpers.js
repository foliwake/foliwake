// A fake deployed Foliwake origin for `foliwake dev --remote` tests. It
// records every request it receives (method, URL, headers) and answers from
// per-path responders; by default it requires HTTP Basic credentials.
import http from 'node:http';

export const PASSWORD = 'pw-Remote-Test-0123456789-secret';
export const USERNAME = 'owner';
export const PNG_HASH = 'a'.repeat(64);
// 1×1 transparent PNG.
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

/** The deployed shell (src/origin/server.ts composePage) around `body`. */
export function deployedPage({
  body, title = 'Remote page', description = 'From the remote site', lang = 'en', contract = 2, env = 'preview',
  template = null,
}) {
  const templateAttribute = template === null ? '' : ` data-template="${template}"`;
  return `<!doctype html>
<html lang="${lang}" data-env="${env}" data-html-contract="${contract}"${templateAttribute}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${description}">
<link rel="stylesheet" href="/code/cd_0123456789abcdef0123456789abcdef/styles/styles.css">
<script type="module" src="/code/cd_0123456789abcdef0123456789abcdef/scripts/components.js"></script>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

export async function startFakeRemote({ auth = { username: USERNAME, password: PASSWORD }, name = 'remote' } = {}) {
  const requests = [];
  const routes = new Map();
  const expected = auth ? `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}` : null;
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    if (expected && req.headers.authorization !== expected) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="demo"', 'Set-Cookie': 'sid=remote', 'Content-Type': 'text/plain' });
      res.end('Unauthorized\n');
      return;
    }
    const pathname = req.url.split('?')[0];
    const responder = routes.get(req.url) ?? routes.get(pathname);
    if (!responder) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found\n');
      return;
    }
    if (typeof responder === 'function') return responder(req, res);
    res.writeHead(responder.status ?? 200, responder.headers ?? { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(responder.body ?? '');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    name,
    origin,
    requests,
    /** Requests whose URL starts with `prefix`. */
    seen: (prefix = '/') => requests.filter((r) => r.url.startsWith(prefix)),
    route(path, responder) {
      routes.set(path, responder);
    },
    page(path, options, headers = {}) {
      routes.set(path, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=60', 'Set-Cookie': 'tracking=1', 'X-Preview-Release': `sr_${'1'.repeat(32)}`, 'X-Code-Release': `cd_${'2'.repeat(32)}`, 'Strict-Transport-Security': 'max-age=1', ...headers }, body: deployedPage(options) });
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** A raw request (no URL normalisation by fetch), resolving to { status, headers, body }. */
export function rawRequest(port, { method = 'GET', path = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}
