// Run by conformance-negative.test.js in a subprocess (not a test file itself): the
// conformance kit against deliberately wrong variants of the fixture plugin.
// The kit must FAIL them (owner decisions R6-c/R6-d):
//   KIT_NEGATIVE=down   an unavailable upstream answered as an empty discovery
//   KIT_NEGATIVE=media  a broken image dropped silently (the page is selected without it)
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { COMMUNITY_PACKAGE, installPlugins, tempDir, writeFixturePages } from '../helpers.js';
import { loadPluginPackage, runConformance } from './index.js';

const deployment = await tempDir('conformance-negative');
await installPlugins(deployment);
const community = await loadPluginPackage(path.join(deployment, 'node_modules', ...COMMUNITY_PACKAGE.split('/')));
const SECRET = 'negative-secret-value-123';
const variant = process.env.KIT_NEGATIVE;

const wrapSession = (session) => {
  const out = {
    checkConnection: (...a) => session.checkConnection(...a),
    beginScan: (...a) => session.beginScan(...a),
    listItems: (...a) => session.listItems(...a),
    readPage: (...a) => session.readPage(...a),
    readMedia: (...a) => session.readMedia(...a),
    close: () => session.close(),
  };
  if (variant === 'down') {
    out.beginScan = async (...a) => {
      try {
        return await session.beginScan(...a);
      } catch {
        return { scanId: 'down', consistency: 'immutable-revision', revision: 'down', binding: 'pages:default' };
      }
    };
    out.listItems = async (scanId, ...a) => (scanId === 'down' ? { items: [], next: null, complete: true } : session.listItems(scanId, ...a));
  }
  if (variant === 'media') {
    out.readPage = async (request, op) => {
      const page = await session.readPage(request, op);
      if (page?.kind !== 'ready') return page;
      for (const ref of page.media) {
        const media = await session.readMedia({ scanId: request.scanId, nativeId: request.nativeId, handle: ref.handle }, op).catch(() => null);
        if (media?.kind !== 'ready') {
          const text = new TextDecoder().decode(page.markdown);
          return { ...page, markdown: new TextEncoder().encode(text.split('\n').filter((l) => !l.includes('![')).join('\n')), media: [] };
        }
      }
      return page;
    };
  }
  return out;
};

runConformance({
  plugin: { ...community, plugin: { ...community.plugin, create: async (settings, ctx) => wrapSession(await community.plugin.create(settings, ctx)) } },
  fixtures: {
    async setup(dir) {
      const upstream = path.join(dir, 'upstream');
      const file = await writeFixturePages(upstream, {
        revision: 'r1',
        token: SECRET,
        items: [
          { nativeId: 'doc:intro', path: '/guides/intro', title: 'Intro', body: 'Hello.', image: { name: 'img/road.jpg', file: 'road.jpg', alt: 'A road' } },
          { nativeId: 'doc:more', path: '/guides/more', title: 'More', body: 'More text.' },
        ],
      });
      const edit = (revision, mutate) => async () => {
        const current = JSON.parse(await readFile(file, 'utf8'));
        mutate(current);
        current.revision = revision;
        await writeFile(file, JSON.stringify(current));
      };
      return {
        source: { id: 'guides', owns: ['/guides'], settings: { file: './upstream/pages.json' }, credentials: { token: 'FIXTURE_TOKEN' } },
        env: { FIXTURE_TOKEN: SECRET },
        secret: SECRET,
        breakMedia: async () => {
          await mkdir(path.join(upstream, 'gone'), { recursive: true });
          await rename(path.join(upstream, 'road.jpg'), path.join(upstream, 'gone', 'road.jpg'));
          await edit('r3', () => {})();
          return 'doc:intro';
        },
        makeEmpty: edit('r4', (d) => {
          d.items = [];
        }),
        makeUnavailable: edit('r5', (d) => {
          d.token = 'rotated-elsewhere';
        }),
      };
    },
  },
});
