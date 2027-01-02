// The site of examples/reader-access on a real `foliwake server`, over HTTP: who gets the closed blocks on live and in a
// preview, with a right password, a wrong one and none; and what an app with a signed grant gets on each host.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { GRANT, ISSUER, RESULT, current, grantFor } from '../helpers/grant-fixture.js';
import { REPO } from '../publish/helpers.js';
import { request, signInWithLink, waitReady } from './one-port-flow.js';

const CLI = path.join(REPO, 'src/cli/foliwake.js');
const SITE = 'readers';
const LIVE = `${SITE}.live.localhost`;
const PREVIEW = `${SITE}.preview.localhost`;
const HISTORY = `${SITE}.history.localhost`;
const PASSWORD = 'preview-password-of-the-tests-0123456789';
const QUIZ = '/camera-quiz';
const CLOSED = /Opening the aperture|front reeds|instructor's comment/;
const MEMBER = { cookie: 'sid=member' };
const PROVIDER = `export default () => ({
  read: async ({ headers }) =>
    headers.cookie === 'sid=member'
      ? { kind: 'session', state: 'signed-in', rights: ['club.read'], validUntil: Date.now() + 1e6 }
      : { kind: 'session', state: 'guest', rights: [], validUntil: null },
});`;

const READER_KEYS = JSON.stringify({ [SITE]: { issuer: ISSUER, keys: [current.publicJwk] } });

let dir;
let port;
let child;
let output = '';

const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });

/** The data folder of the server: the site's code as a repository, and the configuration that names it. */
function writeData(data) {
  const root = path.join(data, 'site');
  mkdirSync(path.join(data, 'storage', SITE), { recursive: true, mode: 0o700 });
  cpSync(path.join(REPO, 'examples/reader-access/site'), root, { recursive: true });
  cpSync(path.join(REPO, 'scripts/components.js'), path.join(root, 'scripts/components.js'));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'The site');
  const source = {
    id: 'content',
    plugin: 'local-markdown',
    owns: ['/'],
    settings: { root: path.join(root, 'content') },
  };
  const site = {
    id: SITE,
    code: { root, repository: null },
    sources: [source],
    storage: { endpoint: `file://${path.join(data, 'storage')}`, bucket: SITE },
    stateDir: path.join(data, 'state', SITE),
    liveHosts: [LIVE],
    liveUrl: `http://${LIVE}:${port}`,
    previewBaseHost: PREVIEW,
    previewTokenEnv: 'READERS__PREVIEW_TOKEN',
  };
  writeFileSync(path.join(data, 'foliwake.config.json'), JSON.stringify({ version: 1, sites: [site] }));
}

function environment(data) {
  const names = ['FOLIWAKE_CONFIG', 'FOLIWAKE_PREVIEW_SECRET', 'FOLIWAKE_STORAGE_ENDPOINT', 'FOLIWAKE_AUTH_SECRET'];
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !names.includes(name)));
  return {
    ...own,
    NODE_NO_WARNINGS: '1',
    FOLIWAKE_DATA_DIR: data,
    FOLIWAKE_DEFAULT_CONFIG: path.join(data, 'foliwake.config.json'),
    FOLIWAKE_LISTEN_HOST: '127.0.0.1',
    FOLIWAKE_PORT: String(port),
    FOLIWAKE_PUBLIC_ORIGIN: `http://localhost:${port}`,
    FOLIWAKE_OWNER_EMAIL: 'owner@example.com',
    FOLIWAKE_READERS: path.join(dir, 'readers.mjs'),
    FOLIWAKE_READER_KEYS: READER_KEYS,
    READERS__PREVIEW_TOKEN: PASSWORD,
  };
}

/** A command of `foliwake` beside the running server, with the settings that its first start wrote. */
function foliwake(data, ...args) {
  const written = readFileSync(path.join(data, 'foliwake.env'), 'utf8').matchAll(/^([A-Z_0-9]+)=(.*)$/gm);
  const settings = Object.fromEntries([...written].map(([, name, value]) => [name, value.replace(/^['"]|['"]$/g, '')]));
  const env = { ...environment(data), ...settings, FOLIWAKE_CONFIG: path.join(data, 'foliwake.config.json') };
  const command = [CLI, ...args, '--site', SITE, '--json'];
  const printed = execFileSync(process.execPath, command, { env, encoding: 'utf8', timeout: 90_000 });
  const answer = JSON.parse(printed.slice(printed.indexOf('{')));
  return answer.result ?? answer;
}

before(
  async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-closed-server-'));
    port = await freePort();
    const data = path.join(dir, 'data');
    writeData(data);
    writeFileSync(path.join(dir, 'readers.mjs'), PROVIDER);
    child = spawn(process.execPath, [CLI, 'server'], { env: environment(data) });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (text) => (output += text));
    await waitReady({ logs: async () => output });
    foliwake(data, 'code', 'prepare');
    const { siteRelease } = foliwake(data, 'preview');
    foliwake(data, 'publish', 'home', 'camera-quiz', '--expect', siteRelease);
  },
  { timeout: 120_000 },
);

after(async () => {
  if (child?.exitCode === null) {
    const gone = new Promise((resolve) => child.on('exit', resolve));
    child.kill('SIGTERM');
    const late = setTimeout(() => child.kill('SIGKILL'), 8000);
    await gone;
    clearTimeout(late);
  }
  rmSync(dir, { recursive: true, force: true });
});

const ask = (host, route, headers = {}) => request(port, `http://${host}:${port}${route}`, { headers });
const isFull = ({ body }) => CLOSED.test(body);
const basic = (text) => ({ authorization: `Basic ${Buffer.from(text).toString('base64')}` });

test('live gives the closed blocks to a member only, and no password of a preview opens them', async () => {
  for (const route of [QUIZ, `${QUIZ}.plain.html`]) {
    const member = await ask(LIVE, route, MEMBER);
    assert.deepEqual([member.status, isFull(member)], [200, true], route);
    for (const headers of [{}, { cookie: 'sid=nobody' }, basic(`preview:${PASSWORD}`)]) {
      const guest = await ask(LIVE, route, headers);
      assert.deepEqual([guest.status, isFull(guest)], [200, false], `${route} ${JSON.stringify(headers)}`);
    }
  }
});

test('a preview shows nothing without its password, at any address and host', async () => {
  const refused = [{}, MEMBER, basic('preview:x'), basic('preview:'), { authorization: 'Bearer x' }];
  const forged = ['foliwake_preview=x', 'foliwake_preview=eyJwIjoiY29va2llIn0.AAAA'].map((cookie) => ({ cookie }));
  for (const headers of [...refused, ...forged]) {
    for (const route of [QUIZ, `${QUIZ}.plain.html`, `${QUIZ}.md`, `${QUIZ}?version=full`]) {
      for (const host of [PREVIEW, `main.${PREVIEW}`, PREVIEW.toUpperCase()]) {
        const answer = await ask(host, route, headers);
        const label = `${host}${route} ${JSON.stringify(headers)}`;
        assert.notEqual(answer.status, 200, label);
        assert.ok(!isFull(answer), label);
      }
    }
  }
});

test('a signed-in owner is handed over to the preview once, and sees both versions there and only there', async () => {
  const owner = await signInWithLink({ origin: `http://localhost:${port}`, port }, output);
  const asked = await ask(PREVIEW, QUIZ, { accept: 'text/html' });
  const given = await request(port, asked.headers.location, { headers: { cookie: owner } });
  const entered = await request(port, given.headers.location);
  const cookie = entered.headers['set-cookie'].find((each) => each.startsWith('foliwake_preview=')).split(';')[0];

  assert.ok(isFull(await ask(PREVIEW, QUIZ, { cookie })));
  const asGuest = await ask(PREVIEW, `${QUIZ}?version=public`, { cookie });
  assert.deepEqual([asGuest.status, isFull(asGuest)], [200, false]);
  assert.ok(!isFull(await ask(LIVE, QUIZ, { cookie })));
  assert.notEqual((await ask(PREVIEW, QUIZ, { cookie: `${cookie.slice(0, -3)}AAA` })).status, 200);
  assert.equal((await request(port, given.headers.location)).status, 403, 'the same ticket again');
  assert.ok(!CLOSED.test(output), 'the log has nothing of it');
});

test('an app with a grant gets the closed blocks on live, and no other host looks at it', async () => {
  for (const route of [QUIZ, `${QUIZ}.plain.html`]) {
    const grant = { [GRANT]: await grantFor(route, { site: SITE }) };
    const given = await ask(LIVE, route, grant);
    assert.deepEqual([given.status, given.headers[RESULT], isFull(given)], [200, 'full', true], route);
    const forged = await ask(LIVE, route, { ...MEMBER, [GRANT]: 'junk' });
    assert.deepEqual([forged.status, forged.headers[RESULT], isFull(forged)], [403, 'refused', false], route);
    for (const host of [PREVIEW, `main.${PREVIEW}`, HISTORY, `r-1--${HISTORY}`, 'localhost']) {
      const plain = await ask(host, route);
      const answer = await ask(host, route, grant);
      assert.equal(answer.status, plain.status, host);
      assert.equal(answer.headers[RESULT], undefined, host);
      assert.ok(!isFull(answer), host);
    }
  }
  assert.match(output, /\/camera-quiz: grant refused, the header is not one JWT of at most 2048 bytes/);
  assert.ok(!output.includes('eyJ'), 'no grant is in the log');
});

test('a server with a private key in the setting does not start, and does not show it', async () => {
  const data = path.join(dir, 'refused');
  const keys = JSON.stringify({ [SITE]: { issuer: ISSUER, keys: [current.privateJwk] } });
  writeData(data);
  const env = { ...environment(data), FOLIWAKE_PORT: String(await freePort()), FOLIWAKE_READER_KEYS: keys };
  const refused = spawnSync(process.execPath, [CLI, 'server'], { env, encoding: 'utf8', timeout: 60_000 });
  const said = `${refused.stdout}${refused.stderr}`;
  assert.ok(refused.status > 0, `exit status ${refused.status}: ${said}`);
  assert.match(said, /FOLIWAKE_READER_KEYS, site "readers" key 1 is a private key/);
  assert.ok(!said.includes(current.privateJwk.d));
});
