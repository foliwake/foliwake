// The conformance kit (foliwake/conformance) over the git-markdown connector
// loaded as a package (loadPluginPackage), driven through the REAL engine
// acquisition (Fixtures.repository, TEST-ONLY seam) against the local forge
// emulator: github.com, gitlab.com and a self-managed GitLab
// (gitlab.example.test, provider "gitlab"). Includes the kit's repository
// cases (fail closed without requestRepository; a sync never uses op.fetch)
// and the partial-media case (breakMedia: the error is tied to the page).
import { readFile } from 'node:fs/promises';
import { after } from 'node:test';

import { loadPluginPackage, runConformance } from '../../../dist/sources/conformance.js';
import { ROAD } from '../../sources/helpers.js';
import { Repos, startEmulator } from '../../acquisition/emulator.js';
import { installed, page, removeDir, tempDir } from './helpers.js';

const privateProjects = {};
let counter = 0;
// The kit registers its tests synchronously and reads Fixtures.repository then: start the emulator first.
const root = await tempDir('kit-repos');
const emulator = await startEmulator({ repos: new Repos(root), private: privateProjects });
after(async () => {
  await emulator?.close();
  await removeDir(root);
});
const plugin = await loadPluginPackage(installed.packageDir);
const road = await readFile(ROAD);

const PROVIDERS = [
  { name: 'github', host: 'github.com', project: (n) => `kit/repo${n}`, settings: {} },
  { name: 'gitlab', host: 'gitlab.com', project: (n) => `kitgroup/sub/repo${n}`, settings: {} },
  { name: 'gitlab-self-managed', host: 'gitlab.example.test', project: (n) => `team/repo${n}`, settings: { provider: 'gitlab' } },
];

for (const provider of PROVIDERS) {
  const fixtures = {
    repository: emulator.seam,
    invalidSettings: [
      { settings: { repository: `http://${provider.host}/a/b`, branch: 'main' }, why: 'http' },
      { settings: { repository: `https://${provider.host}/a/b`, branch: '../x' }, why: 'branch' },
      { settings: { repository: 'https://git.example.org/a/b', branch: 'main' }, why: 'unsupported host with provider auto' },
      { settings: { repository: `https://${provider.host}/a/b`, branch: 'main', subfolder: '../x' }, why: 'subfolder escape' },
    ],
    async setup() {
      counter += 1;
      const project = provider.project(counter);
      await emulator.repos.create(project, {
        'docs/index.md': page('home', 'Home', 'Welcome.\n\n![Road](images/road.jpg)', { path: '/docs' }),
        'docs/guide/intro.md': page('intro', 'Intro', 'Intro text.', { path: '/docs/intro' }),
        'docs/images/road.jpg': road,
        'docs/.drafts/wip.md': page('wip', 'Hidden draft', '', { path: '/docs/wip' }),
        'README.md': 'outside the folder\n',
      });
      return {
        source: { id: 'docs', owns: ['/docs'], settings: { repository: `https://${provider.host}/${project}`, branch: 'main', subfolder: 'docs', ...provider.settings } },
        env: {},
        rename: async () => void (await emulator.repos.commit(project, { 'docs/guide/intro.md': null, 'docs/guide/start.md': page('intro', 'Intro', 'Intro text.', { path: '/docs/intro' }) })),
        breakMedia: async () => {
          await emulator.repos.commit(project, { 'docs/images/road.jpg': null });
          return 'home';
        },
        change: async () => void (await emulator.repos.commit(project, { 'docs/guide/intro.md': page('intro', 'Intro', 'Changed during the fetch.', { path: '/docs/intro' }) })),
        makeUnavailable: async () => {
          privateProjects[project] = 'a-token-the-source-does-not-have';
        },
        makeEmpty: async () => void (await emulator.repos.commit(project, { 'docs/index.md': null, 'docs/guide/intro.md': null, 'docs/images/road.jpg': null, 'docs/.keep': '' })),
      };
    },
  };
  runConformance({ plugin: { ...plugin, id: plugin.id }, fixtures });
}
