// A live site as it is delivered, for tests that compare the two deliveries: a Node origin, and the origin as the
// delivery Worker runs it, behind the read broker with its limits and a response cache.
import http from 'node:http';

import { brokerEntrypoint, createReadBroker } from '@foliwake/origin/read-broker';
import { WORKER_READ_LIMITS, startOrigin } from '@foliwake/origin/server';
import { createBrokerStore } from '../../packages/worker-origin/src/broker-store.js';

export const ORIGIN = 'https://www.example.com';

/** A cache that keeps everything it may, for ever; `calls`: how often it was asked and written. */
export function keepingCache() {
  const entries = new Map();
  const cache = {
    entries,
    calls: 0,
    async match(key) {
      cache.calls += 1;
      return entries.get(key) ?? null;
    },
    put(key, response) {
      cache.calls += 1;
      entries.set(key, response);
    },
  };
  return cache;
}

/** One request; `fetch` would not send a Host of its own. */
export function request(port, route, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: new Headers(res.headers), text });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

export async function listen(t, options) {
  const logged = [];
  const server = await startOrigin({ port: 0, channel: 'live', log: (text) => logged.push(text), ...options });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const ask = (route, options) => request(port, route, options);
  return { ask, logged, port };
}

export const nodeOrigin = (t, store, options = {}) => listen(t, { store, liveUrl: ORIGIN, ...options });

/**
 * The origin as the delivery Worker runs it, over the framed broker and its limits. `deny`: its emergency
 * restrictions, which a test may change.
 */
export async function workerOrigin(t, store, options = {}) {
  const { liveUrl = ORIGIN, verifyToken = async () => false, cache = keepingCache() } = options;
  const deny = [];
  const readLimits = WORKER_READ_LIMITS;
  const broker = createReadBroker({
    store,
    site: 'local',
    verifyToken,
    emergencyDeny: deny,
    limits: readLimits,
  });
  const viaBroker = createBrokerStore(
    brokerEntrypoint(() => broker),
    readLimits.maxObjectBytes,
  );
  const access = { verifyToken, emergencyDeny: deny };
  const origin = { store: viaBroker, access, responseCache: cache, liveUrl, readLimits };
  return { ...(await listen(t, origin)), broker, cache, deny };
}

export const BOTH = Object.entries({ Node: nodeOrigin, Worker: workerOrigin });
