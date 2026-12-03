// A published site for the author's view tests (test/core/authors-view.test.js, test/server/author-view-http.test.js):
// three pages pushed and published on the local store behind a proxy that adds `latencyMs` to every store
// request, and a google-drive-markdown source (`docs: read`) whose Google is a fake over loopback HTTPS that
// waits `latencyMs` too. Two Google Docs documents (`gestures/ru`, `signs/ru`) with an image each.
// `runtime` is the site's core runtime with that source added; `seams` route the plugin to the fake.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { forgetViews } from '../../dist/core/authors/cache.js';
import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { resolveSources } from '../../dist/sources/config.js';
import { DocBuilder, makeDocsDrive } from '../plugins/google-drive-markdown/docs-helpers.js';
import { DOC_MIME, DriveTree, PNG, makeServiceAccount } from '../plugins/google-drive-markdown/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../plugins/google-docs/loopback-google.js';
import { localStoreConfig } from '../store/helpers.js';
import { latencyProxy } from './latency-proxy.js';
import { pagesSite } from './pages-site.js';

export const IMAGE = 'https://lh7-rt.googleusercontent.com/docsz/AD_4nXa-author-view?key=fixture-key-view';
const SA = makeServiceAccount();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A short lesson document: a title, a slide heading, the image and `text`. */
export function lessonDoc(text) {
  const doc = new DocBuilder().title('Gestures');
  doc.heading(2, 'Arm raised');
  doc.picture(IMAGE, 'An officer with a raised arm');
  doc.text(text);
  return doc.json();
}

/** The google-drive-markdown source of the documents, resolved as the site's settings would hold it. */
function docsSource(dir, folderId) {
  const entry = {
    id: 'docs',
    plugin: 'google-drive-markdown',
    owns: ['/lessons'],
    settings: { auth: 'service-account', folderId, identity: 'file-id', docs: 'read' },
    credentials: { serviceAccountKey: 'VIEW_TEST_SA_KEY' },
    mappings: [{ match: '{topic}/{lang:ru|en}.md', path: '/lessons/{topic}/{lang}' }],
  };
  const resolved = resolveSources([entry], { configDir: dir });
  assert.ok(resolved.ok, JSON.stringify(resolved.problems));
  return resolved.sources[0];
}

export async function authorsViewSite({ latencyMs = 60 } = {}) {
  const upstream = localStoreConfig();
  const proxy = await latencyProxy(upstream.endpoint, latencyMs);
  const s = await pagesSite({ count: 3, store: { ...upstream, endpoint: proxy.endpoint } });
  const full = s.ok(await s.wait(await s.core.channels.preview({ site: s.site, pages: null, expect: { preview: null } })), 'preview');
  s.ok(await s.wait(await s.core.channels.publish({ site: s.site, pages: ['p000', 'p001', 'p002'], expect: { preview: full.result.siteRelease } })), 'publish');
  const tree = new DriveTree();
  const ids = {
    gestures: tree.add('gestures/ru', { mimeType: DOC_MIME, version: '17', doc: lessonDoc('Everybody stops.') }),
    signs: tree.add('signs/ru', { mimeType: DOC_MIME, version: '4', doc: lessonDoc('Signs.') }),
  };
  tree.images = { [IMAGE]: PNG };
  const drive = makeDocsDrive(tree, SA);
  const google = await startLoopbackGoogle(async (url, init) => (await sleep(latencyMs), drive.fetch(url, init)));
  const restore = routeGoogleToLoopback({ port: google.port, ca: google.ca });
  const registryFile = path.join(s.dir, 'view.plugins.json');
  writeFileSync(registryFile, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
  process.env.FOLIWAKE_PLUGINS = registryFile;
  process.env.VIEW_TEST_SA_KEY = SA.json;
  const source = docsSource(s.dir, tree.root);
  const runtime = Object.create(s.runtime);
  runtime.siteSettings = async (id) => {
    const settings = await s.runtime.siteSettings(id);
    return { ...settings, sources: [...settings.sources, source] };
  };
  forgetViews();
  return {
    s,
    proxy,
    google,
    tree,
    ids,
    runtime,
    seams: { network: loopbackNetwork, hostLedger: new HostLedger({ dir: null }) },
    coreSite: () => ({ id: s.site, org: 'acme', privateValues: { words: [] } }),
    async close() {
      restore();
      delete process.env.FOLIWAKE_PLUGINS;
      await google.close();
      await s.close();
      await proxy.close();
    },
  };
}
