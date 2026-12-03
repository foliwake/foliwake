// The built-in adapter (Better Auth, magic link) and our accounts behind it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { memoryMail } from '../../dist/auth/mail.js';
import { openServerAuth } from '../../dist/auth/server-auth.js';

const ORIGIN = 'http://127.0.0.1:18099';
let dir;
let auth;
let mail;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-test-auth-'));
  mail = memoryMail();
  auth = await openServerAuth({ configFile: path.join(dir, 'foliwake.config.json'), publicOrigin: ORIGIN, mail, env: { FOLIWAKE_AUTH_SECRET: 's'.repeat(40) } });
  auth.accounts.bootstrap('owner@example.com', { installationAdmin: true });
});
after(async () => {
  await auth?.close();
  await rm(dir, { recursive: true, force: true });
});

let clients = 0;
const nextClient = () => `10.0.${Math.floor(++clients / 250)}.${clients % 250}`;
const ask = (email, headers = { origin: ORIGIN }, client = nextClient()) =>
  auth.adapter.handle(new Request(`${ORIGIN}/auth/sign-in?returnTo=%2Fdevice`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams({ email }).toString() }), client);

async function follow(link) {
  const response = await auth.adapter.handle(new Request(link), nextClient());
  assert.equal(response.status, 302);
  assert.equal(new URL(response.headers.get('location'), ORIGIN).pathname, '/device');
  return response.headers.get('set-cookie').split(';')[0];
}

test('a link is mailed only to an address with an account; the page answers the same either way', async () => {
  const known = await ask('owner@example.com');
  const unknown = await ask('stranger@example.com');
  assert.equal(known.status, 200);
  assert.equal(await known.text(), await unknown.text());
  assert.deepEqual(mail.sent.map((m) => m.to), ['owner@example.com']);
  assert.equal((await ask('owner@example.com', { origin: 'https://evil.example' })).status, 403);
});

test('following the mailed link signs in: the adapter names the identity, our accounts the grant', async () => {
  const link = /https?:\/\/\S+/.exec(mail.sent.at(-1).text)[0];
  const cookie = await follow(link);
  const identity = await auth.adapter.identify(new Request(`${ORIGIN}/device`, { headers: { cookie } }));
  assert.equal(identity.provider, 'builtin');
  assert.equal(identity.email, 'owner@example.com');
  assert.equal(identity.emailVerified, true);
  const account = auth.accounts.accountFor(identity);
  assert.equal(auth.accounts.grantOf(account.id).memberships[0].role, 'admin');
  assert.equal(await auth.adapter.identify(new Request(`${ORIGIN}/device`)), null, 'no cookie, nobody');
  assert.equal((await auth.adapter.handle(new Request(link), nextClient())).headers.get('set-cookie'), null, 'a link works once');
});

test('a server command gets a link without any mail being sent', async () => {
  const before = mail.sent.length;
  const link = await auth.adapter.issueSignInLink('owner@example.com', '/');
  assert.equal(mail.sent.length, before);
  assert.ok(link.startsWith(`${ORIGIN}/auth/api/magic-link/verify?token=`));
  assert.match(await follow(link.replace('callbackURL=%2F', 'callbackURL=%2Fdevice')), /session_token=/);
});

test('links asked for at the same time each go to their own caller; a browser request still mails', async () => {
  auth.accounts.store.createAccount({ email: 'second@example.com' });
  auth.accounts.store.createAccount({ email: 'third@example.com' });
  const before = mail.sent.length;
  const [first, second, page] = await Promise.all([
    auth.adapter.issueSignInLink('owner@example.com', '/device'),
    auth.adapter.issueSignInLink('second@example.com', '/device'),
    ask('third@example.com'),
  ]);
  assert.equal(page.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(mail.sent.slice(before).map((m) => m.to), ['third@example.com'], 'the browser\'s link is mailed');
  const whoFollows = async (link) => (await whoIs(await follow(link))).email;
  assert.deepEqual([await whoFollows(first), await whoFollows(second)], ['owner@example.com', 'second@example.com']);
});

const linkFor = (email) => auth.adapter.issueSignInLink(email, '/device');
const cookieOf = (response) => response.headers.get('set-cookie')?.split(';')[0] ?? null;
const whoIs = (cookie) => auth.adapter.identify(new Request(`${ORIGIN}/device`, { headers: { cookie } }));

test('sign-in state lives in a private directory: 0700, its databases and their sidecars 0600, the secret 0600', async () => {
  const authDir = path.join(dir, '.foliwake.config.json.auth');
  assert.equal((await stat(authDir)).mode & 0o777, 0o700);
  const files = await readdir(authDir);
  assert.ok(files.includes('auth.sqlite') && files.includes('accounts.sqlite') && files.some((f) => f.endsWith('-wal')), files.join(' '));
  for (const file of files) assert.equal((await stat(path.join(authDir, file))).mode & 0o777, 0o600, file);
});

test('limits: at most three mails an address a window, yet nobody locks it out; a client is refused', async () => {
  // Anyone may ask for links to someone else's address. Past three mails in the window the request is
  // answered as always but mails nothing: the member is never refused, and the links already mailed
  // (the attacker's own requests among them) still sign in.
  const victim = 'limited@example.com';
  auth.accounts.store.createAccount({ email: victim });
  const answers = [];
  for (let i = 0; i < 6; i++) answers.push(await ask(victim));
  assert.deepEqual(answers.map((r) => r.status), [200, 200, 200, 200, 200, 200]);
  const pages = await Promise.all(answers.map((r) => r.text()));
  assert.equal(new Set(pages).size, 1, 'the page is the same past the cap');
  const mailed = mail.sent.filter((m) => m.to === victim);
  assert.equal(mailed.length, 3);
  const cookie = await follow(/https?:\/\/\S+/.exec(mailed.at(-1).text)[0]);
  assert.equal((await whoIs(cookie)).email, victim, 'a link mailed during the flood still signs the member in');
  const unknown = [];
  for (let i = 0; i < 4; i++) unknown.push((await ask('nobody@example.com')).status);
  assert.deepEqual(unknown, [200, 200, 200, 200], 'known or not, the answer is the same');
  const many = [];
  for (let i = 0; i < 11; i++) many.push((await ask(`person${i}@example.com`, { origin: ORIGIN }, '10.9.9.9')).status);
  assert.deepEqual(many.slice(-2), [200, 429]);
});

test('an expired link signs nobody in', async () => {
  const link = await linkFor('owner@example.com');
  const db = new DatabaseSync(path.join(dir, '.foliwake.config.json.auth', 'auth.sqlite'));
  db.prepare('UPDATE verification SET expiresAt = ?').run(new Date(Date.now() - 60_000).toISOString());
  db.close();
  const response = await auth.adapter.handle(new Request(link), nextClient());
  assert.equal(cookieOf(response), null);
});

test('one link used twice at once signs in exactly once', async () => {
  const link = await linkFor('owner@example.com');
  const responses = await Promise.all([auth.adapter.handle(new Request(link), nextClient()), auth.adapter.handle(new Request(link), nextClient())]);
  assert.equal(responses.filter((r) => cookieOf(r)?.includes('session_token=')).length, 1);
});

test('signing out revokes the session', async () => {
  const response = await auth.adapter.handle(new Request(await linkFor('owner@example.com')), nextClient());
  const cookie = cookieOf(response);
  assert.ok(await whoIs(cookie));
  const out = await auth.adapter.handle(new Request(`${ORIGIN}/auth/api/sign-out`, { method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' }, body: '{}' }), nextClient());
  assert.equal(out.status, 200);
  assert.equal(await whoIs(cookie), null);
});

test('a failing mail service changes nothing a browser can see', async () => {
  const failing = { send: async () => { throw new Error('mail down'); } };
  const other = await openServerAuth({ configFile: path.join(dir, 'other.config.json'), publicOrigin: ORIGIN, mail: failing, env: { FOLIWAKE_AUTH_SECRET: 's'.repeat(40) } });
  try {
    other.accounts.bootstrap('owner@example.com', { installationAdmin: false });
    const post = (email) => other.adapter.handle(new Request(`${ORIGIN}/auth/sign-in?returnTo=%2F`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, body: `email=${encodeURIComponent(email)}` }), email === 'owner@example.com' ? '10.8.0.1' : '10.8.0.2');
    const [known, unknown] = [await post('owner@example.com'), await post('nobody@example.com')];
    assert.deepEqual([known.status, await known.text()], [unknown.status, await unknown.text()]);
  } finally {
    await other.close();
  }
});

test('Better Auth’s own issuance route is closed: links come only through our limited form', async () => {
  const before = mail.sent.length;
  const post = (route) => auth.adapter.handle(new Request(`${ORIGIN}${route}`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.com', callbackURL: '/' }) }), nextClient());
  for (let i = 0; i < 5; i++) assert.equal((await post('/auth/api/sign-in/magic-link')).status, 404);
  assert.equal((await auth.adapter.handle(new Request(`${ORIGIN}/auth/api/get-session`), nextClient())).status, 404);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(mail.sent.length, before);
});

test('a secret file, and existing files with loose modes, are made 0600 at start', async () => {
  const configFile = path.join(dir, 'files.config.json');
  const authDir = path.join(dir, '.files.config.json.auth');
  const first = await openServerAuth({ configFile, publicOrigin: ORIGIN, env: {} });
  first.accounts.bootstrap('owner@example.com', { installationAdmin: false });
  await first.close();
  assert.equal((await stat(path.join(authDir, 'secret'))).mode & 0o777, 0o600);
  const loose = (await readdir(authDir)).filter((f) => f === 'secret' || f.includes('sqlite'));
  for (const file of loose) await chmod(path.join(authDir, file), 0o644);
  await chmod(authDir, 0o755);
  const second = await openServerAuth({ configFile, publicOrigin: ORIGIN, env: {} });
  try {
    assert.equal((await stat(authDir)).mode & 0o777, 0o700);
    for (const file of loose) assert.equal((await stat(path.join(authDir, file))).mode & 0o777, 0o600, file);
    assert.ok(await second.adapter.issueSignInLink('owner@example.com', '/'), 'the same secret and accounts are read back');
  } finally {
    await second.close();
  }
});

test('closing waits for mail still being sent', async () => {
  const delivered = [];
  const slow = { send: (message) => new Promise((resolve) => setTimeout(() => resolve(void delivered.push(message.to)), 300)) };
  const other = await openServerAuth({ configFile: path.join(dir, 'drain.config.json'), publicOrigin: ORIGIN, mail: slow, env: { FOLIWAKE_AUTH_SECRET: 's'.repeat(40) } });
  other.accounts.bootstrap('owner@example.com', { installationAdmin: false });
  const response = await other.adapter.handle(new Request(`${ORIGIN}/auth/sign-in?returnTo=%2F`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=owner%40example.com' }), '10.7.0.1');
  assert.equal(response.status, 200);
  assert.deepEqual(delivered, [], 'the answer did not wait for the mail');
  await other.close();
  assert.deepEqual(delivered, ['owner@example.com']);
});

test('closing keeps the process alive until the mail drain ends, then closes the database', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const script = `
    const { openServerAuth } = await import(${JSON.stringify(new URL('../../dist/auth/server-auth.js', import.meta.url).href)});
    // A mail service whose work holds nothing open: only the drain timer can keep this process alive.
    const stuck = { send: () => new Promise((resolve) => setTimeout(resolve, 60_000).unref()) };
    const auth = await openServerAuth({ configFile: ${JSON.stringify(path.join(dir, 'alive.config.json'))}, publicOrigin: ${JSON.stringify(ORIGIN)}, mail: stuck, mailDrainMs: 300, env: { FOLIWAKE_AUTH_SECRET: 's'.repeat(40) } });
    auth.accounts.bootstrap('owner@example.com', { installationAdmin: false });
    await auth.adapter.handle(new Request(${JSON.stringify(ORIGIN)} + '/auth/sign-in?returnTo=%2F', { method: 'POST', headers: { origin: ${JSON.stringify(ORIGIN)}, 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=owner%40example.com' }), '10.6.0.1');
    await auth.close();
    console.log('closed');
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], { timeout: 20_000 });
  assert.match(stdout, /^closed$/m);
});

test('a secret file is kept 0600 also when the environment names the secret', async () => {
  const configFile = path.join(dir, 'envsecret.config.json');
  const authDir = path.join(dir, '.envsecret.config.json.auth');
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(authDir, { recursive: true });
  await writeFile(path.join(authDir, 'secret'), `${'f'.repeat(40)}\n`, { mode: 0o644 });
  await chmod(path.join(authDir, 'secret'), 0o644);
  const opened = await openServerAuth({ configFile, publicOrigin: ORIGIN, env: { FOLIWAKE_AUTH_SECRET: 's'.repeat(40) } });
  await opened.close();
  assert.equal((await stat(path.join(authDir, 'secret'))).mode & 0o777, 0o600);
});

test('another process writing the sign-in database never fails a session check or a new link', async () => {
  // Seen as an intermittent 500 on the dashboard's `GET /api/sites/<id>/operations` poll while a test
  // issued a sign-in link from its own process: the session check met that process's lock at once.
  const { spawn } = await import('node:child_process');
  const cookie = await follow(await linkFor('owner@example.com'));
  const file = path.join(dir, '.foliwake.config.json.auth', 'auth.sqlite');
  // As `foliwake account link` or a second service: another process holds the write lock for a moment.
  const holder = `
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(${JSON.stringify(file)});
    db.exec('BEGIN EXCLUSIVE');
    db.prepare("UPDATE verification SET value = value WHERE id = 'none'").run();
    console.log('locked');
    setTimeout(() => { db.exec('COMMIT'); db.close(); }, 400);
  `;
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', holder], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => String(d).includes('locked') && resolve());
    child.once('exit', (code) => reject(new Error(`the lock holder exited with ${code}`)));
  });
  try {
    assert.equal((await whoIs(cookie))?.email, 'owner@example.com', 'a read while another process writes');
    assert.match(await linkFor('owner@example.com'), /magic-link\/verify\?token=/, 'a write waits its turn');
  } finally {
    assert.equal(await exited, 0);
  }
});
