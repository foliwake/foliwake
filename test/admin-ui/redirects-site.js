// A real one-port server in this process, on a free port and a data folder of its own, with two sites on local folder
// storage, for the browser tests of the Redirects screen (redirects-*.test.js). Site `paper` names three redirect
// tables and has rows of every kind: live has an older table, the preview a newer one, so there are rows added,
// replaced and removed, rows left out, notes and folder rules. Site `plain` has no table. Site `closed` has access
// rules that close some of its old addresses. Site `fresh` names a table and has no release. Not a test file.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { startOnePortServer } from '../../dist/server/one-port/server.js';
import { serverSettings } from '../../dist/server/one-port/settings.js';
import { closeLocalStores } from '../../dist/store/index.js';
import { OWNER } from '../admin/helpers.js';
import { REPO, commitCode, git, gitInit } from '../publish/helpers.js';
import { writePage } from '../sources/helpers.js';

const HEAD = 'Source,Destination,Status\n';
const SETTINGS = [
  'version: 1',
  'redirects:',
  '  from:',
  '    - path: moves.csv',
  '    - path: archive/old-links.csv',
  '    - path: archive/items.csv',
  '',
].join('\n');

/** Every page of `paper` by its id; `fresh` is written after the first publication, so live never has it. */
const PAGES = {
  home: '/',
  bridge: '/news/new-bridge',
  contact: '/contact',
  offers: '/offers',
  guides: '/guides',
  city: '/guides/maps/city',
  start: '/guides/start',
  kept: '/library/kept',
  hallo: '/de/hallo',
};

/** The table that is live. */
const FIRST = [
  '/news/bridge.html,/news/new-bridge,301',
  '/news/new-bridge/,/news/new-bridge,308',
  '/news/today,/news/new-bridge#opening,302',
  '/news/withdrawn,,410',
  '/old-contact,/contact,301',
  '/leaflet,/contact,301',
  '/library,/guides,301',
  '/library/*,/guides/*,301',
  '/campaigns/*,/offers,301',
];

/** The table of the preview: a row replaced, one removed, rows and folder rules added, two that are left out. */
export const SECOND = [
  '/news/bridge.html,/news/new-bridge,301',
  '/news/new-bridge/,/news/new-bridge,308',
  '/news/today,/news/new-bridge#opening,302',
  '/news/withdrawn,,410',
  '/old-contact,/contact?from=old,302',
  '/news/soon,/news/fresh,301',
  '/press,/no-such-page,301',
  '/contact,/offers,301',
  '/library,/guides,301',
  '/library/*,/guides/*,301',
  '/library/*.html,/guides/*,301',
  '/library/map.html,/contact,302',
  '/campaigns/*,/offers,301',
  '/de-de/*,/de/*,308',
  '/expired/*,,410',
];

const CLOSED_FIRST = ['/old-open,/open,301', '/closed/a,/open,301'];
const CLOSED_SECOND = [...CLOSED_FIRST, '/closed/b,/open,301', '/secret,/open,301'];

const OLD_LINKS = ['/about-us.php,/old-contact,301', '/team.php,/contact,301'];

/** So many rows that the list is read in parts. */
export const ITEMS = 230;
const items = () => Array.from({ length: ITEMS }, (_, n) => `/archive/item-${n + 1}.html,/offers,301`);

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const ONE_TABLE = 'version: 1\nredirects:\n  from:\n    - path: moves.csv\n';
const ACCESS = 'version: 1\nallow: ["/**"]\ndeny: ["/closed/**", "/secret"]\n';
const SITES = ['paper', 'plain', 'closed', 'fresh'];

/** `files`: the settings of the site by their name, `site.yaml` and perhaps `access.yaml`. */
async function codeRoot(dir, files) {
  await mkdir(dir, { recursive: true });
  for (const sub of ['components', 'scripts', 'styles']) {
    await cp(path.join(REPO, sub), path.join(dir, sub), { recursive: true });
  }
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text);
  gitInit(dir);
  git(dir, 'add', ...Object.keys(files));
  commitCode(dir, 'site code');
}

function entry(dataDir, id, previewDomain) {
  return {
    id,
    code: { root: `./${id}-code`, repository: null, defaultBranch: 'main' },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `./${id}-content` } }],
    storage: { endpoint: pathToFileURL(path.join(dataDir, 'storage')).href, bucket: id },
    stateDir: `./state/${id}`,
    liveHosts: [`${id}.example.com`],
    previewBaseHost: `${id}.${previewDomain}`,
  };
}

async function installation() {
  const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), 'foliwake-redirects-ui-')));
  const port = await freePort();
  const env = { FOLIWAKE_PUBLIC_ORIGIN: `http://localhost:${port}` };
  const settings = serverSettings(env, { dataDir, port });
  const configFile = path.join(dataDir, 'foliwake.config.json');
  // A folder store must be private to its owner.
  const folder = { recursive: true, mode: 0o700 };
  for (const id of SITES) await mkdir(path.join(dataDir, 'storage', id), folder);
  await codeRoot(path.join(dataDir, 'paper-code'), { 'site.yaml': SETTINGS });
  await codeRoot(path.join(dataDir, 'plain-code'), { 'site.yaml': 'version: 1\n' });
  await codeRoot(path.join(dataDir, 'closed-code'), { 'site.yaml': ONE_TABLE, 'access.yaml': ACCESS });
  await codeRoot(path.join(dataDir, 'fresh-code'), { 'site.yaml': ONE_TABLE });
  const sites = SITES.map((id) => entry(dataDir, id, settings.previewDomain));
  await writeFile(configFile, JSON.stringify({ version: 1, sites }, null, 2));
  return { dataDir, settings, configFile };
}

/** Writes a table of a site, of `paper` unless another is named. */
export const tableWriter =
  (dataDir) =>
  async (file, rows, site = 'paper') => {
    const at = path.join(dataDir, `${site}-content`, file);
    await mkdir(path.dirname(at), { recursive: true });
    await writeFile(at, HEAD + rows.join('\n') + '\n');
  };

async function content(dataDir) {
  const root = path.join(dataDir, 'paper-content');
  for (const [id, pagePath] of Object.entries(PAGES)) {
    await writePage(root, `${id}.md`, { id, pagePath, title: id });
  }
  for (const site of ['plain', 'closed', 'fresh']) {
    await writePage(path.join(dataDir, `${site}-content`), 'home.md', { id: 'home', pagePath: '/', title: 'Home' });
  }
  await writePage(path.join(dataDir, 'closed-content'), 'open.md', { id: 'open', pagePath: '/open', title: 'Open' });
  const table = tableWriter(dataDir);
  await table('moves.csv', CLOSED_FIRST, 'closed');
  await table('moves.csv', ['/old,/,301'], 'fresh');
  await table('moves.csv', FIRST);
  await table('archive/old-links.csv', OLD_LINKS);
  await table('archive/items.csv', items());
}

function steps(operator) {
  const done = async (operation, what) => {
    const input = { site: operation.site, id: operation.id, until: 'commit', timeoutMs: 120_000 };
    const ended = await operator.operations.wait(input);
    assert.equal(ended.state, 'succeeded', `${what}: ${JSON.stringify([ended.error, ended.result])}`);
    return ended.result;
  };
  const previewNow = async (site) => (await operator.sites.status({ site })).preview?.site_release ?? null;
  const preview = async (site) => {
    const expect = { preview: await previewNow(site) };
    return done(await operator.channels.preview({ site, pages: null, expect }), `preview of ${site}`);
  };
  const publish = async (site, pages) => {
    const expect = { preview: await previewNow(site) };
    const input = { site, pages, expect, includeRedirects: true, acceptRedirectOmissions: true };
    return done(await operator.channels.publish(input), `publication of ${site}`);
  };
  return { done, preview, publish };
}

/**
 * Live gets the first table and every page but `fresh`; the preview then gets the second table and `fresh`. `closed`
 * gets two rows live, one of them at a closed address, and two more closed ones in the preview.
 */
async function releases(operator, dataDir) {
  const { done, preview, publish } = steps(operator);
  for (const site of ['paper', 'plain', 'closed']) {
    await done(await operator.code.prepare({ site }), `code of ${site}`);
  }
  await preview('closed');
  await publish('closed', ['home', 'open']);
  await tableWriter(dataDir)('moves.csv', CLOSED_SECOND, 'closed');
  await preview('closed');
  await preview('paper');
  await publish('paper', Object.keys(PAGES));
  const fresh = { id: 'fresh', pagePath: '/news/fresh', title: 'fresh' };
  await writePage(path.join(dataDir, 'paper-content'), 'fresh.md', fresh);
  await tableWriter(dataDir)('moves.csv', SECOND);
  await preview('paper');
  await preview('plain');
}

/**
 * Starts the server with both sites previewed, `paper` also published. `signIn(page)` signs the owner in; `table`
 * rewrites a table of `paper` in its source; `close()` stops the server and removes the data folder.
 */
export async function redirectsServer() {
  const { dataDir, settings, configFile } = await installation();
  await content(dataDir);
  const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
  const server = await startOnePortServer({ settings, configFile, runtime, log() {} });
  const close = async () => {
    await server.close();
    await closeCore(runtime);
    closeLocalStores();
    await rm(dataDir, { recursive: true, force: true });
  };
  try {
    const operator = createOperatorCaller(runtime);
    await releases(operator, dataDir);
    server.auth.accounts.bootstrap(OWNER, { installationAdmin: true });
    const signIn = async (page) => page.goto(await server.auth.adapter.issueSignInLink(OWNER, '/'));
    return { origin: settings.publicOrigin, operator, table: tableWriter(dataDir), signIn, close };
  } catch (error) {
    await close();
    throw error;
  }
}
