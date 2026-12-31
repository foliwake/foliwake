// A published site with an image original in its store, for the delivery tests of contract C
// (docs/contracts/media-catalog.md §8): live and preview listeners as `foliwake server` runs them (one per channel, by
// Host), a branch host with code of its own, and a draft preview. The page's picture carries EXIF with a marker and a
// GPS position; the same bytes are stored as an original at `private/<sha256>.jpg`.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';

import { startSitesOrigin } from '@foliwake/origin/server';
import sharp from 'sharp';

import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { createPublisher } from '../../dist/publish/index.js';
import { createWorkspace } from '../integration/helpers.js';

export const MARKER = 'foliwake-exif-marker-7f3a';
export const PREVIEW_TOKEN = 'private-site-preview-token-0123456789abcdef';
const REVISION = `git:${'1'.repeat(40)}`;

export const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** A JPEG with EXIF: a marker in its copyright and a GPS position. */
export async function exifJpeg(source) {
  const exif = { IFD0: { Copyright: MARKER }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '55/1 45/1 0/1' } };
  const bytes = await sharp(source).jpeg().withExif(exif).toBuffer();
  assert.ok(bytes.includes(MARKER), 'the fixture carries its marker');
  return bytes;
}

/** GET (or `method`) on a listener with an explicit Host; the status, headers and body. */
export function request(port, pathname, { host, method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port, path: pathname, method, headers: { host, ...headers } };
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

export const previewAuth = {
  authorization: `Basic ${Buffer.from(`preview:${PREVIEW_TOKEN}`).toString('base64')}`,
};

async function readJson(store, key) {
  const found = await store.get(key);
  assert.equal(found.status, 'ok', key);
  return JSON.parse(found.body.toString('utf8'));
}

/** The content releases live and preview point to (preview records are kept under `preview/`). */
export async function contentReleasesOf(store) {
  const releases = [];
  for (const [pointer, prefix] of [
    ['refs/live.json', ''],
    ['refs/preview.json', 'preview/'],
  ]) {
    const ref = await readJson(store, pointer);
    const site = await readJson(store, `${prefix}site-releases/${ref.site_release}.json`);
    releases.push(await readJson(store, `${prefix}content-releases/${site.content_release}.json`));
  }
  return releases;
}

// Routes under `/private/` that are no private key: a query index, a sitemap and a page.
const QUERY = `version: 1
indices:
  pages:
    include: ["/**"]
    target: /private/index.json
    properties: [title]
`;
const SETTINGS = 'version: 1\nsitemap: { target: /private/sitemap.xml }\n';
const LIVE_URL = 'https://cat.example.com';
const PRIVATE_HELP = '---\nid: private-help\npath: /private/help\ntitle: Private help\n---\n\n# Private help\n';
export const PRIVATE_LIKE_ROUTES = ['/private/index.json', '/private/sitemap.xml', '/private/help'];

async function publishedSite(store) {
  const workspace = await createWorkspace();
  const picture = await exifJpeg(workspace.file('content/images/road.jpg'));
  await workspace.write('content/images/road.jpg', picture);
  await workspace.write('query.yaml', QUERY);
  await workspace.write('site.yaml', SETTINGS);
  await workspace.write('content/private-help.md', PRIVATE_HELP);
  await workspace.commit('A picture with EXIF, an index and a page under /private/');
  const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
  const options = { store, dbPath, cwd: workspace.cwd, site: 'cat', settleDelayMs: 5 };
  const publisher = await createPublisher({ ...options, liveUrl: LIVE_URL });
  const published = [await publisher.init({ requestedBy: 'test' })];
  published.push(await publisher.publish({ pages: ['home', 'help', 'private-help'], requestedBy: 'test' }));
  for (const result of published) assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return { workspace, publisher, picture, dbPath };
}

async function selectBranch(store, dbPath) {
  const branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
  assert.equal((await branches.bootstrap({ requestedBy: 'test' })).state, 'done');
  const live = await readJson(store, 'refs/live.json');
  const { code_release: codeRelease } = await readJson(store, `site-releases/${live.site_release}.json`);
  const selected = { branch: 'feature/x', codeRelease, sourceRevision: REVISION, requestedBy: 'test' };
  assert.equal((await branches.select(selected)).state, 'done');
  return branches;
}

async function listen(channel, sites) {
  const server = await startSitesOrigin({ channel, port: 0, sites, log() {} });
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

/**
 * The site over `store`: published, previewed with a draft, a branch selected, the original stored privately, and
 * the live and preview listeners started. `hosts` are the three kinds of host with the listener that serves each.
 */
export async function startPrivateSite(store) {
  const { workspace, publisher, picture, dbPath } = await publishedSite(store);
  const branches = await selectBranch(store, dbPath);
  await workspace.replace('content/help.md', 'We are here to help', 'A draft of help');
  assert.equal((await publisher.preview({ pages: ['home', 'help'], requestedBy: 'test' })).state, 'done');
  const sha = sha256Of(picture);
  await store.putCreateOnly(`private/${sha}.jpg`, picture, 'image/jpeg');
  const site = { id: 'cat', store, liveHosts: ['cat.localhost'], previewBaseHost: 'preview.cat.localhost' };
  const served = { ...site, defaultBranch: 'main', liveUrl: LIVE_URL };
  const live = await listen('live', [served]);
  const preview = await listen('preview', [{ ...served, authToken: PREVIEW_TOKEN }]);
  const hosts = [
    { name: 'live', port: live.port, host: 'cat.localhost', headers: {} },
    { name: 'preview', port: preview.port, host: 'preview.cat.localhost', headers: previewAuth },
    {
      name: 'branch',
      port: preview.port,
      host: `${branchLabel('feature/x')}.preview.cat.localhost`,
      headers: previewAuth,
    },
  ];
  const close = async () => {
    await live.close();
    await preview.close();
    publisher.close();
    branches.close();
    await workspace.remove();
  };
  return { sha, picture, hosts, close };
}
