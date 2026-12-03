// The conformance kit over a Git connector driven through the REAL engine
// acquisition (the draft Git acquisition API, Fixtures.repository) against the local
// forge emulator, for GitHub and GitLab — on macOS and Linux, no platform skip.
// The connector is the test fixture `git-plugin.js`, not the rewrite.
import { readFile } from 'node:fs/promises';
import { after } from 'node:test';

import { runConformance } from '../../dist/sources/conformance.js';
import { ROAD } from '../sources/helpers.js';
import { startEmulator, Repos } from './emulator.js';
import { gitPlugin, page } from './git-plugin.js';
import { removeDir, tempDir } from './helpers.js';

const privateProjects = {};
let counter = 0;

// The kit registers its tests synchronously and reads Fixtures.repository then: start the emulator first.
const root = await tempDir('kit-repos');
const emulator = await startEmulator({ repos: new Repos(root), private: privateProjects });
after(async () => {
  await emulator?.close();
  await removeDir(root);
});

for (const provider of ['github', 'gitlab']) {
  const plugin = gitPlugin({ id: `git-kit-${provider}` });
  const conformancePlugin = { id: plugin.descriptor.id, packageVersion: plugin.descriptor.packageVersion, normalizationVersion: plugin.descriptor.normalizationVersion, descriptor: plugin.descriptor, plugin };
  const fixtures = {
    repository: emulator.seam,
    async setup() {
      counter += 1;
      const project = provider === 'github' ? `kit/repo${counter}` : `kitgroup/repo${counter}`;
      const road = await readFile(ROAD);
      await emulator.repos.create(project, {
        'docs/index.md': page('home', 'Home', '/docs', 'Welcome.', 'images/road.jpg'),
        'docs/guide/intro.md': page('intro', 'Intro', '/docs/intro'),
        'docs/images/road.jpg': road,
        'README.md': 'outside the folder\n',
      });
      const host = provider === 'github' ? 'github.com' : 'gitlab.com';
      return {
        source: { id: 'docs', owns: ['/docs'], settings: { repository: `https://${host}/${project}`, branch: 'main', subfolder: 'docs' } },
        env: {},
        rename: async () => void (await emulator.repos.commit(project, { 'docs/guide/intro.md': null, 'docs/guide/start.md': page('intro', 'Intro', '/docs/intro') })),
        breakMedia: async () => {
          await emulator.repos.commit(project, { 'docs/images/road.jpg': null });
          return 'home';
        },
        change: async () => void (await emulator.repos.commit(project, { 'docs/guide/intro.md': page('intro', 'Intro', '/docs/intro', 'Changed during the fetch.') })),
        makeUnavailable: async () => {
          privateProjects[project] = 'a-token-the-source-does-not-have';
        },
        makeEmpty: async () => void (await emulator.repos.commit(project, { 'docs/index.md': null, 'docs/guide/intro.md': null, 'docs/images/road.jpg': null, 'docs/.keep': '' })),
      };
    },
  };
  runConformance({ plugin: conformancePlugin, fixtures });
}
