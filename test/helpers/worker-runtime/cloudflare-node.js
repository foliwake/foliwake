// Stand-in for `cloudflare:node` (register.js). On Cloudflare `httpServerHandler({ port })` hands each request to the
// Node server that listens on that port inside the isolate, which opens no socket. Here that server listens on a
// free loopback port instead, and each request is sent to it over HTTP with its method, path, query and headers.
import http from 'node:http';

const internalPorts = new Set();
const listening = new Map();
const servers = new Set();
const listen = http.Server.prototype.listen;

// A listen on a port a handler names takes a free loopback port; any other listen is left as it is.
http.Server.prototype.listen = function listenInside(...args) {
  const [port] = args;
  if (typeof port !== 'number' || !internalPorts.has(port)) return listen.apply(this, args);
  servers.add(this);
  const ready = new Promise((resolve) => listen.call(this, 0, '127.0.0.1', () => resolve(this.address().port)));
  listening.set(port, ready);
  return this;
};

const NO_BODY = new Set([101, 204, 205, 304]);

function forward(port, request) {
  const url = new URL(request.url);
  const headers = Object.fromEntries(request.headers);
  const options = { host: '127.0.0.1', port, method: request.method, path: url.pathname + url.search, headers };
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const hasBody = request.method !== 'HEAD' && !NO_BODY.has(res.statusCode);
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(res.headers)) responseHeaders.set(name, [value].flat().join(', '));
        resolve(
          new Response(hasBody ? Buffer.concat(chunks) : null, { status: res.statusCode, headers: responseHeaders }),
        );
      });
    });
    req.on('error', reject);
    req.end();
  });
}

/** Closes the servers that listen inside: a test ends with them. */
export async function closeServers() {
  const closing = [...servers].map((server) => new Promise((resolve) => server.close(resolve)));
  servers.clear();
  for (const server of closing) await server;
}

export function httpServerHandler({ port }) {
  internalPorts.add(port);
  return {
    async fetch(request) {
      const ready = listening.get(port);
      if (!ready) throw new Error(`nothing listens on internal port ${port}`);
      return forward(await ready, request);
    },
  };
}
