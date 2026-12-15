// An API listener with the upload routes, as a child process of upload-memory.test.js, so that its memory is its own
// and it can be killed:
//   node --expose-gc upload-server.mjs   (settings in FOLIWAKE_UPLOAD_SERVER, JSON: see below)
// Its one site `acme` stores files in a local folder store (the Docker default) or in an S3 bucket, with
// `files.limits.audio` raised to 400 MB under an installation ceiling of 400 MB, and indexed files up to their ceiling.
// Accounts live in `authDir`, so a restarted server knows the key of the first one; spooled parts live in its own
// folder under `scratchDir`, as in production (src/files/upload/scratch-folder.ts), so a restarted server holds none of
// them.
// Messages: it sends {ready, base, key} once listening; on 'reset' it starts measuring from now, on 'report' it sends
// the peak growth of JavaScript heap plus buffers and of the resident set since then.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { openServerAuth } from '../../dist/auth/server-auth.js';
import { AuthStore, normaliseUserCode } from '../../dist/http/auth-store.js';
import { startApiServer } from '../../dist/http/server.js';
import { processScratchDir } from '../../dist/files/upload/scratch-folder.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { createS3Store, ensureBucket, openStore } from '../../dist/store/index.js';

/** { mode: 'local' | 's3', folder?, s3?, authDir, scratchDir, key?, timeoutMs?, partBytes?, largeOver? } */
const settings = JSON.parse(process.env.FOLIWAKE_UPLOAD_SERVER);
const MB = 1024 * 1024;
const OWNER = 'owner@example.com';
const AUTH_ENV = { FOLIWAKE_AUTH_SECRET: 's'.repeat(40) };
const ceilings = { maxReleaseBytes: 1024 * MB, maxBytes: { audio: 400 * MB } };
const limits = { audio: { maxBytes: 400 * MB }, indexed: { maxBytes: 2048 * MB } };
const DATA = resolveDataSettings({ files: { allow: ['indexed'], limits } }, ceilings);

const inUse = () => {
  const { heapUsed, arrayBuffers, external, rss } = process.memoryUsage();
  return { heap: heapUsed + Math.max(arrayBuffers, external), rss };
};
let base = inUse();
let peak = { ...base };
setInterval(() => {
  const now = inUse();
  peak = { heap: Math.max(peak.heap, now.heap), rss: Math.max(peak.rss, now.rss) };
}, 2).unref();

async function storeOf() {
  if (settings.mode === 's3') return createS3Store({ ...settings.s3, timeoutMs: settings.timeoutMs ?? 60_000 });
  const endpoint = pathToFileURL(settings.folder).href;
  const store = openStore({ endpoint, bucket: 'site', region: 'us-east-1', accessKeyId: 'x', secretAccessKey: 'x' });
  await ensureBucket(store);
  return store;
}

async function openAuth(publicOrigin) {
  const auth = await openServerAuth({
    configFile: path.join(settings.authDir, 'foliwake.config.json'),
    publicOrigin,
    env: AUTH_ENV,
  });
  try {
    auth.accounts.bootstrap(OWNER, { installationAdmin: false });
  } catch (error) {
    if (error.code !== 'ALREADY_BOOTSTRAPPED') throw error;
  }
  return auth;
}

// A key for the owner, through the device flow, approved in the accounts file as the browser would.
async function keyOf(api, accountsFile, accountId) {
  const post = (route, body) =>
    fetch(`${api.publicOrigin}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const started = await (await post('/api/auth/device/code', { client: 'upload-test', host: 'test' })).json();
  const store = new AuthStore(accountsFile);
  if (!store.decide(normaliseUserCode(started.user_code), Date.now(), { approve: accountId }))
    throw new Error('not approved');
  store.close();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const answer = await (await post('/api/auth/device/token', { device_code: started.device_code })).json();
  if (!answer.access_token) throw new Error(`no key: ${JSON.stringify(answer)}`);
  return answer.access_token;
}

const scratchDir = processScratchDir(settings.scratchDir);
const site = { id: 'acme', store: await storeOf(), storage: 'acme-storage', settings: DATA, scratchDir };
const { partBytes, largeOver } = settings;
let auth;
const runtime = {
  logDetail: (detail) => console.error(detail),
  sites: async () => [{ id: 'acme', privateValues: { words: [] } }],
};
const api = await startApiServer({
  runtime,
  port: 0,
  deviceFlow: { intervalS: 1 },
  openAuth: async (publicOrigin) => (auth = await openAuth(publicOrigin)),
  files: { fileSiteOf: async () => site, partBytes, largeOver },
});
const accountId = auth.accounts.store.accountByEmail(OWNER).id;
const key = settings.key ?? (await keyOf(api, auth.accountsFile, accountId));

process.on('message', (message) => {
  if (message === 'reset') {
    globalThis.gc?.();
    base = inUse();
    peak = { ...base };
    process.send({ reset: true });
  }
  if (message === 'report') {
    const growth = { heap: (peak.heap - base.heap) / MB, rss: (peak.rss - base.rss) / MB };
    process.send({ report: { heap: Math.round(growth.heap), rss: Math.round(growth.rss) } });
  }
});
process.send({ ready: true, base: api.publicOrigin, key });
