// Everything of the engine that answers a request for a stored file, each started over the store of download-site.js,
// for the table of test/files/download-only-responders.test.js. A responder is `ask(path, { method, headers })`, how
// it answers a download (`sends`, `sendsWhole`: without ranges or HEAD, or `refuses`), whether a cache of its own
// `caches` it, and the reads of downloads it made of its store.
import http from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { WORKER_READ_LIMITS, brokerEntrypoint, createReadBroker } from '@foliwake/origin/read-broker';
import { startOrigin, startSitesOrigin } from '@foliwake/origin/server';
import { mediaHandler } from '@foliwake/server/handlers';

import { HistoryService } from '../../dist/history/origin.js';
import { sessionMediaRoutes } from '../../dist/http/session-media.js';
import { startIntegrationServer } from '../../dist/integration/server.js';
import { createPreviewGate } from '../../dist/server/one-port/preview-gate.js';
import { forChannel, servedSite } from '../../dist/server/origin-sites.js';
import { createDevServer } from '../../dist/server/server.js';
import { createRemoteDevServer } from '../../dist/server/remote-dev.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { startUploadApi } from '../files/upload-helpers.js';
import { LIVE_HOST, SITE, buildHistoryFixture } from '../history/fixture.js';
import { makeWorkspace } from '../publish/helpers.js';
import {
  BRANCH_HOST,
  LISTED,
  LISTED_SVG,
  PREVIEW_HOST,
  PUBLISHED,
  downloadStore,
  watchedDownloads,
} from './download-site.js';
import { request } from './ranges-only-site.js';
import { current } from './service-token-fixture.js';
import { loadWorker, setWorkerEnv } from './worker-runtime/register.js';

const PREVIEW_TOKEN = 'download-site-preview-token';
const PREVIEW_LOGIN = { Authorization: `Basic ${Buffer.from(`preview:${PREVIEW_TOKEN}`).toString('base64')}` };
const quiet = () => {};

const listening = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const closing = (server) => () => new Promise((resolve) => server.close(resolve));

/** Requests to a listener on this computer, with `host` and `login` on each. */
const asking =
  (port, { host, login = {} } = {}) =>
  (pathname, { method, headers = {} } = {}) =>
    request(port, pathname, { method, host, headers: { ...login, ...headers } });

/** The site as `foliwake server` and `foliwake serve` hand it to a listener. */
const served = (store) =>
  servedSite(
    { id: 'files', liveHosts: ['files.localhost'], previewBaseHost: PREVIEW_HOST, previewToken: PREVIEW_TOKEN },
    store,
  );

async function originResponder(channel, { host, login }) {
  const { reads, store } = watchedDownloads(await downloadStore());
  const server = await startSitesOrigin({ channel, port: 0, sites: forChannel([served(store)], channel), log: quiet });
  const ask = asking(server.address().port, { host, login });
  return { answer: 'sends', reads, ask, close: closing(server) };
}

/** The preview listener behind the gate of the one-port server, which adds or passes the preview's credential. */
async function gatedResponder() {
  const { reads, store } = watchedDownloads(await downloadStore());
  const sites = forChannel([served(store)], 'preview');
  const preview = await startSitesOrigin({ channel: 'preview', port: 0, sites, log: quiet });
  const gate = createPreviewGate({
    auth: () => null,
    publicOrigin: 'http://admin.localhost',
    previewDomain: 'files.localhost',
    scheme: 'http',
    previewSite: async () => ({ id: 'files', org: 'default', previewToken: PREVIEW_TOKEN }),
  });
  const server = http.createServer(async (req, res) => {
    if (await gate.pass(req, res)) preview.emit('request', req, res);
  });
  const ask = asking(await listening(server), { host: PREVIEW_HOST, login: PREVIEW_LOGIN });
  const close = async () => {
    await closing(server)();
    await closing(preview)();
  };
  return { answer: 'sends', reads, ask, close };
}

function brokerBinding(store) {
  const verifyToken = async () => false;
  const broker = createReadBroker({ store, site: 'files', verifyToken, limits: WORKER_READ_LIMITS });
  const entry = brokerEntrypoint(() => broker);
  return {
    readAnswer: (...call) => entry.readAnswer(...call),
    headAsset: (key) => broker.headAsset(key),
    openAsset: (key, range) => broker.openAsset(key, range),
  };
}

/** The delivery Worker's own entry point, its edge cache and a real broker; each answer's work for the cache is done. */
async function workerResponder() {
  const { reads, store } = watchedDownloads(await downloadStore());
  setWorkerEnv({
    SITE: 'files',
    READ_BROKER: brokerBinding(store),
    CACHE_HOST: 'origin.example.com',
    TOKEN_ISSUER: 'issuer.example.com',
    TOKEN_PUBLIC_JWK: JSON.stringify({ keys: [current.publicJwk] }),
    EMERGENCY_DENY: '[]',
    LIVE_URL: '',
  });
  const worker = await loadWorker();
  const { settled } = await import('./worker-runtime/cloudflare-workers.js');
  const { closeServers } = await import('./worker-runtime/cloudflare-node.js');
  async function ask(pathname, { method = 'GET', headers = {} } = {}) {
    const response = await worker.fetch(
      new Request(`https://files.example.com${pathname}`, { method, headers }),
      {},
      {},
    );
    const body = Buffer.from(await response.arrayBuffer());
    await settled();
    return { status: response.status, headers: Object.fromEntries(response.headers), body };
  }
  return { answer: 'sends', caches: true, reads, ask, close: closeServers };
}

/** An origin over a store that reads whole objects only. */
async function wholeReadsResponder() {
  const { reads, store } = watchedDownloads(await downloadStore());
  const server = await startOrigin({ port: 0, log: quiet, channel: 'live', store: { get: store.get } });
  return { answer: 'refuses', status: 503, reads, ask: asking(server.address().port), close: closing(server) };
}

async function historyResponder() {
  const memory = createMemoryStore();
  const fixture = await buildHistoryFixture(memory);
  const release = fixture.releases.R1;
  const read = async (key) => JSON.parse((await memory.get(key)).body.toString());
  const contentKey = `content-releases/${(await read(`site-releases/${release}.json`)).content_release}.json`;
  const record = await read(contentKey);
  for (const { key, bytes } of LISTED) {
    record.entries['/'].media.push(key);
    await memory.putCreateOnly(key, bytes);
  }
  const { reads, store } = watchedDownloads(memory);
  const { get } = store;
  const edited = { status: 'ok', body: Buffer.from(JSON.stringify(record)), token: '"edited"', contentType: null };
  store.get = (key, ...rest) => (key === contentKey ? Promise.resolve(edited) : get(key, ...rest));
  const site = { id: SITE, store, liveHosts: [LIVE_HOST], dbPath: fixture.dbPath };
  const service = new HistoryService({ sites: [site], adminAlive: () => true, log: quiet });
  const server = await service.listen({ port: 0 });
  const opened = await service.open({ site: SITE, release, adminSession: 'a', timeZone: 'UTC' });
  const { host, pathname, search } = new URL(opened.url);
  const entered = await request(service.port, `${pathname}${search}`, { host });
  const login = { cookie: entered.headers['set-cookie'][0].split(';')[0] };
  const close = async () => {
    await closing(server)();
    fixture.publisher.close();
  };
  return { answer: 'refuses', status: 403, reads, ask: asking(service.port, { host, login }), close };
}

async function reviewResponder() {
  const { reads, store } = watchedDownloads(await downloadStore());
  const listed = new Set(LISTED.map(({ key }) => key));
  const runtime = {
    config: { id: 'c1', drupalOrigin: 'http://drupal.example.com' },
    engine: { store },
    store: { targetHasMedia: (_connection, key) => listed.has(key) },
    secrets: { reviewUser: 'reviewer', reviewPassword: 'test-password' },
    isActive: () => true,
  };
  const server = startIntegrationServer({ runtimes: new Map([['c1', runtime]]), worker: {}, log: quiet });
  const port = await listening(server);
  const login = { Authorization: `Basic ${Buffer.from('reviewer:test-password').toString('base64')}` };
  return { answer: 'refuses', status: 403, reads, ask: asking(port, { login }), close: closing(server) };
}

/** The files API with a sign-in key; `settings` null: a site that takes no data files. */
async function filesApiResponder() {
  const { reads, store } = watchedDownloads(await downloadStore());
  const api = await startUploadApi();
  api.use(store, null);
  async function ask(pathname, { method = 'GET', headers = {} } = {}) {
    const url = `${api.api.base}/api/sites/acme/files/${pathname.replace(/^\/media\//, '')}`;
    const response = await fetch(url, { method, headers: { authorization: `Bearer ${api.authorKey}`, ...headers } });
    const body = Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers: Object.fromEntries(response.headers), body };
  }
  return { answer: 'sendsWhole', reads, ask, close: () => api.close() };
}

/** The same address with a dashboard session: only uploads of the files API answer one, never a download. */
async function dashboardResponder() {
  const handle = sessionMediaRoutes({ runtime: { logDetail: quiet } });
  const server = http.createServer((req, res) =>
    handle(req, res, req.url, { principal: 'test:author', memberships: [] }),
  );
  const ask = asking(await listening(server));
  const onFilesApi = (pathname, options) => ask(pathname.replace(/^\/media\//, '/api/sites/acme/files/'), options);
  return { answer: 'refuses', status: 404, reads: [], ask: onFilesApi, close: closing(server) };
}

/** `foliwake dev` over a folder that holds the same bytes under the names they are asked by; no page links one. */
async function devResponder() {
  const workspace = await makeWorkspace();
  const contentRoot = path.join(workspace, 'content');
  await mkdir(contentRoot, { recursive: true });
  for (const [ext, { hash, bytes }] of Object.entries(PUBLISHED)) {
    for (const name of [`${hash}.fwdl`, `${hash}.${ext}`]) await writeFile(path.join(contentRoot, name), bytes);
  }
  const data = { allow: ['.fwdl', ...Object.keys(PUBLISHED).map((ext) => `.${ext}`)], maxReleaseBytes: 1e9 };
  const server = createDevServer({ cwd: workspace, contentRoot, data, log: quiet });
  const ask = asking(await listening(server));
  return { answer: 'refuses', status: 404, reads: [], ask, close: closing(server) };
}

/** The live listener of a site with this store, at an address that a program on this computer can ask. */
export const deployedSite = (store) =>
  startSitesOrigin({
    channel: 'live',
    port: 0,
    sites: forChannel([servedSite({ id: 'files', liveHosts: ['127.0.0.1'] }, store)], 'live'),
    log: quiet,
  });

/** `foliwake dev --remote` over the live listener of the site; `reads`: those of that listener. */
async function remoteDevResponder() {
  const { reads, store } = watchedDownloads(await downloadStore());
  const site = await deployedSite(store);
  const target = { channel: 'live', origin: `http://127.0.0.1:${site.address().port}`, auth: null, from: 'test' };
  const cwd = await makeWorkspace();
  const server = createRemoteDevServer({ cwd, target, authorization: null, log: quiet });
  const ask = asking(await listening(server));
  const close = async () => {
    await closing(server)();
    site.closeAllConnections();
    await closing(site)();
  };
  return { answer: 'sends', reads, ask, close };
}

/** The media proxy of an application (`@foliwake/server`, as installed): it takes images only. */
async function applicationProxyResponder() {
  const reads = [];
  const client = {
    async request(_channel, upstreamPath) {
      if (/\.fwdl$/i.test(upstreamPath)) reads.push(`fetch ${upstreamPath}`);
      if (upstreamPath === LISTED_SVG.path) {
        return new Response(LISTED_SVG.bytes, { headers: { 'Content-Type': 'image/svg+xml' } });
      }
      return new Response('Not found', { status: 404 }); // as a site answers for an address no release lists
    },
  };
  const handle = mediaHandler({}, client, { authorizePreview: false });
  async function ask(pathname, { method = 'GET', headers = {} } = {}) {
    const sent = new Request(`https://app.example.com/_media${pathname}`, { method, headers });
    const response = await handle(sent, { path: [pathname.replace(/^\/media\//, '')] });
    const body = Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers: Object.fromEntries(response.headers), body };
  }
  return { answer: 'refuses', status: 404, reads, ask, close: async () => {} };
}

const LIVE = { host: 'files.localhost' };
const PLAIN_PREVIEW = { host: PREVIEW_HOST, login: PREVIEW_LOGIN };
const BRANCH_PREVIEW = { host: BRANCH_HOST, login: PREVIEW_LOGIN };

/** Name → how it is started. */
export const RESPONDERS = {
  'the live listener': () => originResponder('live', LIVE),
  'the preview listener': () => originResponder('preview', PLAIN_PREVIEW),
  'a branch host': () => originResponder('preview', BRANCH_PREVIEW),
  'the preview behind the one-port gate': gatedResponder,
  'the Worker over its read broker': workerResponder,
  'an origin that cannot stream': wholeReadsResponder,
  'the history viewer': historyResponder,
  'the review of an integration': reviewResponder,
  'the files API': filesApiResponder,
  'the dashboard': dashboardResponder,
  'foliwake dev': devResponder,
  'foliwake dev --remote': remoteDevResponder,
  'the media proxy of an application': applicationProxyResponder,
};
