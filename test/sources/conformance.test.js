// The conformance kit (`foliwake/conformance`) run against the bundled
// local-markdown plugin and the fixture community plugin, which is loaded as
// a real package directory with loadPluginPackage() (no engine branch for it).
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { bundledRegistry } from '../../dist/sources/registry.js';
import { loadPluginPackage, runConformance } from './conformance/index.js';
import { COMMUNITY_PACKAGE, installPlugins, makeFolder, tempDir, writeFixturePages } from './helpers.js';

const local = bundledRegistry().get('local-markdown');
runConformance({
  plugin: local,
  fixtures: {
    async setup(dir) {
      const root = path.join(dir, 'content');
      await makeFolder(root, [
        { file: 'index.md', id: 'home', pagePath: '/', title: 'Home', image: './images/road.jpg' },
        { file: 'guides/intro.md', id: 'intro', pagePath: '/intro', title: 'Intro' },
      ]);
      return {
        source: { id: 'content', owns: ['/'], settings: { root: './content' } },
        env: {},
        rename: () => rename(path.join(root, 'guides', 'intro.md'), path.join(root, 'start.md')),
        breakMedia: () => chmod(path.join(root, 'images', 'road.jpg'), 0o000),
        change: async () => {
          const file = path.join(root, 'index.md');
          await writeFile(file, (await readFile(file, 'utf8')).replace('Text.', 'Changed during the fetch.'));
        },
        makeEmpty: async () => {
          await rm(path.join(root, 'index.md'));
          await rm(path.join(root, 'guides'), { recursive: true });
        },
        makeUnavailable: () => rm(root, { recursive: true, force: true }),
      };
    },
    invalidSettings: [
      { settings: {}, why: 'root is required' },
      { settings: { root: 42 }, why: 'root must be a string' },
    ],
  },
});

// The kit with site block definitions (Fixtures.blocks): a blocks-v2 page syncs as with live code.
runConformance({
  plugin: local,
  fixtures: {
    blocks: { tip: { fields: [{ name: 'title', type: 'heading', level: 3 }, { name: 'body', type: 'text', max: null }] } },
    async setup(dir) {
      const root = path.join(dir, 'content');
      await makeFolder(root, [
        { file: 'index.md', id: 'home', pagePath: '/', title: 'Home', image: './images/road.jpg', extraFrontMatter: 'authoring: blocks-v2\n', body: 'Text.\n\n:::tip\n\n### Mirrors\n\nCheck them.\n\n:::' },
        { file: 'guides/intro.md', id: 'intro', pagePath: '/intro', title: 'Intro' },
      ]);
      return {
        source: { id: 'content', owns: ['/'], settings: { root: './content' } },
        env: {},
        rename: () => rename(path.join(root, 'guides', 'intro.md'), path.join(root, 'start.md')),
        breakMedia: () => chmod(path.join(root, 'images', 'road.jpg'), 0o000),
        change: async () => {
          const file = path.join(root, 'index.md');
          await writeFile(file, (await readFile(file, 'utf8')).replace('Text.', 'Changed during the fetch.'));
        },
        makeEmpty: async () => {
          await rm(path.join(root, 'index.md'));
          await rm(path.join(root, 'guides'), { recursive: true });
        },
        makeUnavailable: () => rm(root, { recursive: true, force: true }),
      };
    },
  },
});

const deployment = await tempDir('conformance-deployment');
await installPlugins(deployment);
const community = await loadPluginPackage(path.join(deployment, 'node_modules', ...COMMUNITY_PACKAGE.split('/')));
const SECRET = 'fixture-secret-value-123';
const communityFixtures = {
    paginated: true,
    async setup(dir) {
      const upstream = path.join(dir, 'upstream');
      const file = await writeFixturePages(upstream, {
        revision: 'r1',
        token: SECRET,
        items: [
          { nativeId: 'doc:intro', path: '/guides/intro', title: 'Intro', body: 'Hello.', image: { name: 'img/road.jpg', file: 'road.jpg', alt: 'A road' } },
          { nativeId: 'doc:more', path: '/guides/more', title: 'More', body: 'More text.' },
          { nativeId: 'doc:third', path: '/guides/third', title: 'Third', body: 'Third text.' },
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
        rename: edit('r2', (d) => {
          d.items[0].title = 'Introduction';
          d.items[0].path = '/guides/introduction';
        }),
        breakMedia: async () => {
          await mkdir(path.join(upstream, 'gone'), { recursive: true });
          await rename(path.join(upstream, 'road.jpg'), path.join(upstream, 'gone', 'road.jpg'));
          await edit('r3', () => {})();
        },
        change: edit('r9', (d) => {
          d.items[0].body = 'Changed during the fetch.';
        }),
        makeEmpty: edit('r4', (d) => {
          d.items = [];
        }),
        makeUnavailable: edit('r5', (d) => {
          d.token = 'rotated-elsewhere';
        }),
      };
    },
    invalidSettings: [
      { settings: {}, why: 'file is required' },
      { settings: { file: './upstream/pages.json', pageSize: 0 }, why: 'below the schema minimum' },
      { settings: { file: './upstream/pages.json', pageSize: 80 }, why: 'refused by the plugin validateConfig' },
    ],
};
runConformance({ plugin: community, fixtures: communityFixtures });

// A Docs-like plugin that — like the Google Docs
// connector — refuses to run without SessionContext.registerSecret, registers a
// value it obtains at run time and logs it; the kit's direct session must offer
// registerSecret and redact like the engine. Its invalid settings carry the
// credential value as input: only what the engine reports is checked.
const RUNTIME_SECRET = 'runtime-access-token-7f3c9a';
const secretPages = {
  ...community,
  id: 'secret-pages',
  descriptor: { ...community.descriptor, id: 'secret-pages' },
  plugin: {
    ...community.plugin,
    async create(settings, ctx) {
      if (typeof ctx.registerSecret !== 'function') throw Object.assign(new Error('this plugin needs SessionContext.registerSecret'), { code: 'SOURCE_UNSUPPORTED' });
      ctx.registerSecret(RUNTIME_SECRET);
      ctx.logger.info(`obtained a runtime token ${RUNTIME_SECRET}`);
      const session = await community.plugin.create(settings, ctx);
      // Like the Docs connector: an image that cannot be
      // read fails readPage of its page with the plugin's own code.
      return {
        ...session,
        checkConnection: (...a) => session.checkConnection(...a),
        beginScan: (...a) => session.beginScan(...a),
        listItems: (...a) => session.listItems(...a),
        readMedia: (...a) => session.readMedia(...a),
        close: () => session.close(),
        async readPage(request, op) {
          const page = await session.readPage(request, op);
          if (page?.kind === 'ready') {
            for (const ref of page.media) {
              const media = await session.readMedia({ scanId: request.scanId, nativeId: request.nativeId, handle: ref.handle }, op).catch(() => null);
              if (media?.kind !== 'ready') {
                return {
                  kind: 'error',
                  nativeId: request.nativeId,
                  diagnostic: { code: 'SOURCE_UNAVAILABLE', severity: 'error', operation: 'readPage', source: ctx.sourceId, nativeId: request.nativeId, origin: null, message: 'an image of this document could not be exported', fix: null, retryable: true },
                  retryable: true,
                  retryAfterMs: null,
                };
              }
            }
          }
          return page;
        },
      };
    },
  },
};
runConformance({
  plugin: secretPages,
  fixtures: {
    ...communityFixtures,
    async setup(dir) {
      const fixture = await communityFixtures.setup(dir);
      return { ...fixture, breakMedia: async () => (await fixture.breakMedia(), 'doc:intro') };
    },
    invalidSettings: [...communityFixtures.invalidSettings, { settings: { file: `./upstream/${SECRET}.json`, pageSize: 80 }, why: 'refused by validateConfig; the input itself contains the credential value' }],
  },
});
