// One small live site in a store that both deliveries reach: the Node origin through the engine's own adapter, and
// the Workers over HTTP, as they reach an S3 store. It has an open page with a picture and code, a closed page,
// a redirect and a sitemap.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { startS3Server } from '../inspect/s3-server.js';
import { commitCode, git, makeWorkspace, open, writeContent } from '../publish/helpers.js';

export const LIVE_URL = 'https://www.example.com';
export const OPEN_PAGE = '/open';
export const CLOSED_PAGE = '/lessons/a';
export const MOVED_FROM = '/old';

const SETTINGS = `version: 1
sitemap: true
chrome:
  footer: /footer
redirects:
  from:
    - path: moves.csv
`;
const ACCESS = 'version: 1\nallow: ["/**"]\ndeny: ["/lessons/**"]\n';
const MOVES = `Source,Destination,Status\n${MOVED_FROM},${OPEN_PAGE},\n`;

const page = (id, route) =>
  `---\nid: ${id}\npath: ${route}\ntitle: Title ${id}\n---\n\n# Title ${id}\n\nBody of ${id}\n`;

function committed(result) {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return result;
}

async function workspaceWithRules() {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, 'site.yaml'), SETTINGS);
  await writeFile(path.join(ws, 'access.yaml'), ACCESS);
  git(ws, 'add', 'site.yaml', 'access.yaml');
  commitCode(ws, 'rules');
  return ws;
}

async function writePages(ws) {
  const footer = '---\nid: footer\npath: /footer\nfragment: footer\ntitle: Footer\n---\n';
  await writeContent(ws, 'footer.md', `${footer}\n![Footer](./images/road.jpg)\n`);
  await writeContent(ws, 'open.md', page('open', OPEN_PAGE));
  await writeContent(ws, 'lesson.md', page('lesson', CLOSED_PAGE));
  await writeContent(ws, 'moves.csv', MOVES);
}

async function publishAll(publisher) {
  committed(await publisher.init({}));
  const preview = committed(await publisher.preview({}));
  const pages = ['home', 'open', 'lesson', 'footer'];
  const published = await publisher.publish({
    pages,
    expect: { preview: preview.siteRelease },
    includeRedirects: true,
  });
  assert.equal(committed(published).accepted?.redirects, true, JSON.stringify(published.redirects));
}

/** The store's listener (test/inspect/s3-server.js), holding the published site. */
export async function publishedSite(t) {
  const s3 = await startS3Server({ ranges: true });
  t.after(() => s3.close());
  const ws = await workspaceWithRules();
  await writePages(ws);
  const redirects = { supportsFormat: async () => true };
  const publisher = await open(ws, s3.store, { liveUrl: LIVE_URL, purger: null, redirects });
  try {
    await publishAll(publisher);
  } finally {
    await publisher.close();
  }
  return s3;
}
