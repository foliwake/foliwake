// A small controllable HTTP reverse proxy for the Drupal editor demo (TEST
// ONLY). It sits on one hop of the demo stack and can, per request:
//   - pass it through (default), keeping the Host header;
//   - refuse it (the socket is destroyed: "connection lost / port blocked");
//   - hang it (never answered: a blocked peer, bounded by the caller's timeout);
//   - forward it and drop the answer, or answer only after `delayMs` (the
//     request ran upstream, the caller never hears back in time: a "lost
//     answer"; note curl transparently resends a request whose reused
//     connection was reset, so a timeout is the reliable way to lose it);
//   - replace the response body for one path (A→B→A: B bytes served while
//     the upstream still has A);
//   - run an async hook before forwarding and after the answer (to change the
//     upstream between the two);
//   - hold it until released, then forward it (to change the upstream while a
//     reader is waiting for its answer).
// Every request is logged as { at, method, url, status, ms, action } (no
// headers, no bodies, so no secret is ever recorded).
import http from 'node:http';

export async function startProxy({ name, targetPort, targetHost = '127.0.0.1', port = 0, host = '127.0.0.1' }) {
  const log = [];
  /** Rules are checked in order; the first that matches handles the request. */
  const rules = [];
  const held = new Set();

  const server = http.createServer((req, res) => {
    const started = Date.now();
    const entry = { at: new Date(started).toISOString(), method: req.method, url: req.url, status: null, ms: null, action: 'pass' };
    log.push(entry);
    const done = (status, action) => {
      entry.status = status;
      entry.ms = Date.now() - started;
      if (action) entry.action = action;
    };
    const rule = rules.find((r) => (r.method ? r.method === req.method : true) && r.match(req.url) && (r.times === undefined || r.times > 0));
    if (rule && rule.times !== undefined) rule.times -= 1;
    if (rule) rule.hits = (rule.hits ?? 0) + 1;
    const action = rule?.action ?? 'pass';
    if (action === 'refuse') {
      done(null, 'refuse');
      req.socket.destroy();
      return;
    }
    if (action === 'hang') {
      entry.action = 'hang';
      held.add(res);
      res.on('close', () => {
        held.delete(res);
        done(null, 'hang');
      });
      return;
    }
    const forward = async () => {
      if (action === 'hold') {
        entry.action = 'hold';
        rule.onReach?.(req.url);
        await rule.released;
      }
      if (rule?.before) await rule.before(req.url);
      const upstream = http.request({ host: targetHost, port: api.targetPort, path: req.url, method: req.method, headers: req.headers }, async (up) => {
        const chunks = [];
        for await (const chunk of up) chunks.push(chunk);
        let body = Buffer.concat(chunks);
        const headers = { ...up.headers };
        if (action === 'replace' && up.statusCode === 200) {
          body = Buffer.from(rule.body);
          headers['content-length'] = String(body.length);
          delete headers['transfer-encoding'];
          delete headers.etag;
          delete headers['last-modified'];
        }
        if (rule?.after) await rule.after(req.url);
        if (action === 'late-answer') await new Promise((resolve) => setTimeout(resolve, rule.delayMs ?? 7000));
        if (action === 'drop-answer') {
          done(up.statusCode, 'drop-answer');
          req.socket.destroy();
          return;
        }
        res.writeHead(up.statusCode ?? 502, headers);
        res.end(body);
        done(up.statusCode, action);
      });
      upstream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'text/plain' });
          res.end('upstream unreachable\n');
        }
        done(502, 'upstream-error');
      });
      req.pipe(upstream);
    };
    forward().catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
      done(500, 'proxy-error');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const api = {
    name,
    /** Upstream port (may be set after start, e.g. once the upstream exists). */
    targetPort,
    port: server.address().port,
    origin: `http://${host}:${server.address().port}`,
    log,
    /**
     * Adds a rule: { match(url) → bool, method?, action: 'refuse'|'hang'|'drop-answer'|'replace'|'pass',
     * times? (default: until removed), body? (replace), before?/after? (async hooks) }. Returns it.
     */
    rule(r) {
      rules.push(r);
      return r;
    },
    /** Holds matching requests until release(); `reached` resolves when the first one arrives. */
    hold(match, { method } = {}) {
      let release;
      let reached;
      const r = { match, method, action: 'hold', released: new Promise((resolve) => (release = resolve)) };
      r.reached = new Promise((resolve) => (reached = resolve));
      r.onReach = (url) => reached(url);
      rules.push(r);
      return {
        rule: r,
        reached: r.reached,
        release: () => {
          const i = rules.indexOf(r);
          if (i >= 0) rules.splice(i, 1);
          release();
        },
      };
    },
    remove(r) {
      const i = rules.indexOf(r);
      if (i >= 0) rules.splice(i, 1);
    },
    clear() {
      rules.length = 0;
    },
    /** Ends every hanging request (their callers see a dropped connection). */
    releaseHung() {
      for (const res of [...held]) res.destroy();
    },
    since(index) {
      return log.slice(index);
    },
    close: () =>
      new Promise((resolve) => {
        for (const res of [...held]) res.destroy();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
  return api;
}

// A TCP-level pass-through (the purge hop: Node's HTTP parser rejects the
// BAN method, so purges are forwarded as raw bytes). `refuse = true` drops
// every new connection (the purge fails as if the cache were unreachable).
export async function startTcpProxy({ name, targetPort = 0, targetHost = '127.0.0.1', port = 0, host = '127.0.0.1' }) {
  const net = await import('node:net');
  const api = { name, targetPort, refuse: false, connections: 0, refused: 0 };
  const sockets = new Set();
  const server = net.createServer((client) => {
    if (api.refuse) {
      api.refused += 1;
      client.destroy();
      return;
    }
    api.connections += 1;
    const upstream = net.connect(api.targetPort, targetHost);
    sockets.add(client);
    sockets.add(upstream);
    const end = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on('error', end).on('close', end);
    upstream.on('error', end).on('close', end);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  api.port = server.address().port;
  api.origin = `http://${host}:${api.port}`;
  api.close = () =>
    new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });
  return api;
}
