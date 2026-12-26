// A proxy in front of the local S3 store that holds, fails or watches single requests of a site's storage, by method
// and object key: for faults between core and its store, also of core in another process. Headers, and so signatures,
// pass unchanged. A request that reached the proxy is on its way: it lands when its rule lets it, whether its sender
// still waits, gave up or was killed.
import http from 'node:http';

const bodyOf = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
};

/** Sends one request on; answers its status, headers and body. */
function forward(to, { method, url, headers, body }) {
  return new Promise((resolve, reject) => {
    const options = { host: to.hostname, port: to.port, method, path: url, headers };
    const out = http.request(options, async (answer) => {
      resolve({ status: answer.statusCode, headers: answer.headers, body: await bodyOf(answer) });
    });
    out.on('error', reject);
    out.end(body);
  });
}

/** The object key of a path-style request (`/<bucket>/<key>`); empty for a request of the bucket. */
const keyOf = (url) => decodeURIComponent(new URL(url, 'http://x').pathname.split('/').slice(2).join('/'));

export async function faultProxy(target) {
  const to = new URL(target);
  let rules = [];
  /** Every request that arrived, as `<method> <key>`. */
  const asked = [];

  const take = (method, key) => {
    const rule = rules.find((each) => each.method === method && each.key.test(key) && each.times > 0);
    if (rule) rule.times -= 1;
    return rule;
  };

  async function answer(req, res) {
    const request = { method: req.method, url: req.url, headers: req.headers, body: await bodyOf(req) };
    asked.push(`${request.method} ${keyOf(request.url)}`);
    const rule = take(request.method, keyOf(request.url));
    if (rule?.status) return res.writeHead(rule.status).end();
    await rule?.before?.();
    const got = await forward(to, request);
    await rule?.after?.(got);
    if (res.destroyed) return undefined;
    return res.writeHead(got.status, got.headers).end(got.body);
  }

  const server = http.createServer((req, res) => {
    answer(req, res).catch(() => res.destroy());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  /**
   * The next `times` requests of `method` for a key that fits: `status` answers them without the store; `before` runs
   * before one is sent on, `after` once the store answered and before its sender hears it.
   */
  const rule = (method, key, { times = 1, ...faults }) => void rules.push({ method, key, times, ...faults });

  /**
   * Holds the next such request: `reached` once it is here (`at: 'answer'`: once the store answered it), `land()` lets
   * it go on and ends when it did.
   */
  function hold(method, key, { at = 'request' } = {}) {
    const { promise: reached, resolve: arrive } = Promise.withResolvers();
    const { promise: gate, resolve: open } = Promise.withResolvers();
    const { promise: landed, resolve: end } = Promise.withResolvers();
    const wait = () => {
      arrive();
      return gate;
    };
    if (at === 'answer') rule(method, key, { after: (got) => wait().then(() => end(got.status)) });
    else rule(method, key, { before: wait, after: (got) => end(got.status) });
    const land = () => {
      open();
      return landed;
    };
    return { reached, land };
  }

  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    asked,
    rule,
    hold,
    clear: () => (rules = []),
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
