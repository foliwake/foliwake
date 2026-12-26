// A Git source of the import tests: `lessons/` of a repository on the forge emulator, its pictures in a fake Drive
// folder behind art keys, and a working copy whose `_art/` git ignores, as `foliwake art pull` leaves it. The source is
// not the site's primary one, so its pages get ids of their own, which the plugin writes into their front matter.
// Not a test file: import-site.js uses it.
import '../isolate-ledger.js';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { liveSyncInputs, publishedPagesReader } from '../../dist/operations/site-content.js';
import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { loadRegistry } from '../../dist/sources/registry.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../plugins/google-docs/loopback-google.js';
import { startForge } from '../plugins/git-markdown/forge.js';
import { DriveTree, makeDrive, makeServiceAccount } from '../plugins/google-drive-markdown/helpers.js';

const PROJECT = 'acme/handbook';
const PERSON = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
const git = (folder, ...words) => execFileSync('git', ['-C', folder, ...PERSON, ...words], { encoding: 'utf8' });

async function fakeDrive() {
  const account = makeServiceAccount();
  const tree = new DriveTree();
  const drive = makeDrive(tree, account);
  const server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
  const restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
  process.env.DRIVE_SA_KEY = account.json;
  const close = async () => {
    restore();
    await server.close();
    delete process.env.DRIVE_SA_KEY;
  };
  return { tree, close };
}

export async function gitSource() {
  const forge = await startForge();
  const { tree, close } = await fakeDrive();
  const first = '---\nid: first\npath: /first\ntitle: First\n---\n\n# First\n';
  await forge.repos.create(PROJECT, { '.gitignore': '_art/\n', 'lessons/first.md': first });
  const driveImages = { auth: 'service-account', folderId: tree.root };
  const settings = { repository: `https://github.com/${PROJECT}`, branch: 'main', subfolder: 'lessons', driveImages };
  const credentials = { serviceAccountKey: 'DRIVE_SA_KEY' };
  const registry = await loadRegistry({ env: {} });
  return {
    sources: [{ id: 'lessons', plugin: 'git-markdown', owns: ['/'], settings, credentials }],
    /** The id of a picture in the Drive folder. */
    picture: (name, bytes) => tree.add(`store/${name}.png`, bytes),
    clone(folder) {
      execFileSync('git', ['clone', '-q', forge.repos.gitDir(PROJECT), folder]);
      return path.join(folder, 'lessons');
    },
    /** Commits the working copy, and syncs the source. */
    async send(root, site) {
      git(root, 'add', '-A', '.');
      git(root, 'commit', '-q', '--allow-empty', '-m', 'change');
      git(root, 'push', '-q', 'origin', 'HEAD:main');
      const result = await syncSource(site, 'lessons', {
        ...liveSyncInputs(site),
        registry,
        env: process.env,
        publishedPages: publishedPagesReader(site),
        hostLedger: new HostLedger({ dir: null }),
        network: loopbackNetwork,
        testSeams: { acquisition: forge.seam },
        acquisition: { idleMs: 5000 },
        minFreeBytes: 0,
      });
      if (!['selected', 'unchanged'].includes(result.status)) throw new Error(JSON.stringify(result));
    },
    async close() {
      await close();
      await forge.close();
    },
  };
}
