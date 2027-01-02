// FOLIWAKE_READER_KEYS: the public keys of the apps that ask for closed blocks with a signed grant, by site. A value that
// cannot be used stops the start and is never shown; a key counts for its site, until the server starts without it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { startOriginSet } from '../../dist/server/one-port/origins.js';
import { readReaderKeys } from '../../dist/server/one-port/reader-keys.js';
import { SettingsError, serverSettings } from '../../dist/server/one-port/settings.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import {
  GRANT,
  ISSUER,
  PUBLIC_KEYS,
  RESULT,
  claimsOf,
  current,
  grantFor,
  previous,
  signed,
} from '../helpers/grant-fixture.js';
import { SECRETS, clubSite, preview, reviewed, write } from '../publish/club-site.js';
import { request } from '../publish/delivery-origins.js';
import { cleanupAll } from '../publish/helpers.js';

const SITES = ['club', 'other'];
const [publicKey] = PUBLIC_KEYS;
const settingOf = (entry, siteId = 'club') => JSON.stringify({ [siteId]: entry });
const entryWith = (keys) => ({ issuer: ISSUER, keys });
const isFull = ({ text }) => SECRETS.some((secret) => text.includes(secret));

let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-reader-keys-'));
});
after(async () => {
  closeLocalStores();
  await rm(dir, { recursive: true, force: true });
  await cleanupAll();
});

test('empty and unset mean that no site has keys', () => {
  for (const env of [{}, { FOLIWAKE_READER_KEYS: '' }]) {
    const { siteIds, grantsOf } = readReaderKeys(serverSettings(env).readerKeys);
    assert.deepEqual([siteIds, grantsOf('club')], [[], null]);
  }
});

test('a site with keys has one verifier, which stays the same; the others have none', () => {
  const value = settingOf(entryWith(PUBLIC_KEYS));
  const { siteIds, grantsOf } = readReaderKeys(serverSettings({ FOLIWAKE_READER_KEYS: value }).readerKeys);
  assert.deepEqual(siteIds, ['club']);
  assert.equal(typeof grantsOf('club'), 'function');
  assert.equal(grantsOf('club'), grantsOf('club'));
  for (const siteId of ['other', 'constructor', '__proto__']) assert.equal(grantsOf(siteId), null);
});

const keysNamed = (count) => Array.from({ length: count }, (_, n) => ({ ...publicKey, kid: `key-${n}` }));

const WRONG = {
  'not JSON': ['club-app', /FOLIWAKE_READER_KEYS is not valid JSON/],
  'a list': ['[]', /cannot be used: it must be/],
  'a key set without a site': [JSON.stringify({ keys: PUBLIC_KEYS }), /site "keys" must be/],
  'one key without a site': [JSON.stringify(current.privateJwk), /site "kty" must be/],
  'no issuer': [settingOf({ keys: PUBLIC_KEYS }), /site "club" needs an "issuer"/],
  'an empty issuer': [settingOf({ issuer: ' ', keys: PUBLIC_KEYS }), /needs an "issuer"/],
  'no keys': [settingOf({ issuer: ISSUER }), /must list 1–10 public keys/],
  'an empty list of keys': [settingOf(entryWith([])), /must list 1–10 public keys/],
  'eleven keys': [settingOf(entryWith(keysNamed(11))), /must list 1–10 public keys/],
  'a private key': [settingOf(entryWith([current.privateJwk])), /site "club" key 1 is a private key/],
  'a private key beside a public one': [
    settingOf(entryWith([previous.publicJwk, current.privateJwk])),
    /key 2 is a private key/,
  ],
  'a repeated kid': [settingOf(entryWith([publicKey, publicKey])), /is listed twice/],
  'a key without a kid': [settingOf(entryWith([{ ...publicKey, kid: undefined }])), /needs a "kid"/],
  'another curve': [settingOf(entryWith([{ ...publicKey, crv: 'P-384' }])), /must be an ES256 public key/],
  'a shared secret': [settingOf(entryWith([{ kty: 'oct', k: 'c2VjcmV0', kid: 'a' }])), /is a private key/],
  'a mistyped point': [settingOf(entryWith([{ ...publicKey, x: publicKey.y }])), /are not a point of P-256/],
  'more than it knows': [settingOf({ ...entryWith(PUBLIC_KEYS), right: 'club.read' }), /has more than "issuer"/],
};

test('ten keys are the most, and any value that cannot be used is a wrong setting that is not shown', () => {
  readReaderKeys(settingOf(entryWith(keysNamed(10))));
  for (const [name, [value, message]] of Object.entries(WRONG)) {
    assert.throws(
      () => readReaderKeys(value),
      (error) => {
        assert.ok(error instanceof SettingsError, name);
        assert.match(error.message, message, name);
        for (const secret of [current.privateJwk.d, publicKey.x, publicKey.y, 'c2VjcmV0']) {
          assert.ok(!error.message.includes(secret), name);
        }
        return true;
      },
    );
  }
});

/** The configuration of a server whose two sites have the club's releases, each in a bucket of its own. */
async function twoClubs(t) {
  const club = await clubSite(t);
  await write(club, {});
  await reviewed(club, await preview(club));
  const folder = await mkdtemp(path.join(dir, 'server-'));
  const endpoint = pathToFileURL(path.join(folder, 'storage')).href;
  const siteOf = async (id) => {
    const store = openStore({ endpoint, bucket: id, region: 'us-east-1', accessKeyId: 'x', secretAccessKey: 'x' });
    await ensureBucket(store);
    for (const key of club.store.keys()) {
      const { body, contentType } = await club.store.get(key);
      await store.putCreateOnly(key, body, contentType);
    }
    return {
      id,
      code: { root: './club', repository: null },
      sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
      stateDir: `./state-${id}`,
      storage: { endpoint, bucket: id },
      liveHosts: [`${id}.localhost`],
      previewBaseHost: `preview.${id}.localhost`,
    };
  };
  const configFile = path.join(folder, 'foliwake.config.json');
  const sites = [];
  for (const id of SITES) sites.push(await siteOf(id));
  await writeFile(configFile, JSON.stringify({ version: 1, sites }));
  return configFile;
}

/** The listeners of a server with this setting, for the time of `work`. */
async function served({ configFile, readerKeys }, work) {
  const logged = [];
  const origins = await startOriginSet({ configFile, log: (line) => logged.push(line), readerKeys });
  const server = http.createServer((req, res) =>
    origins[req.headers.host.startsWith('preview.') ? 'preview' : 'live'](req, res),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const ask = async (Host, route, grant) => {
    const headers = { Host, ...(grant === undefined ? {} : { [GRANT]: grant }) };
    const answer = await request(server.address().port, route, { headers });
    return [answer.status, answer.headers.get(RESULT), isFull(answer)];
  };
  try {
    await work({ ask, logged });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    origins.close();
  }
}

const FULL = [200, 'full', true];
const REFUSED = [403, 'refused', false];
const PUBLIC = [200, null, false];

test('each site of a server has its own keys; previews and sites without keys ignore a grant', async (t) => {
  const configFile = await twoClubs(t);
  const both = JSON.stringify({ club: entryWith([publicKey]), other: entryWith([publicKey]) });
  const clubGrant = await grantFor('/quiz', { site: 'club' });
  await served({ configFile, readerKeys: both }, async ({ ask, logged }) => {
    assert.deepEqual(await ask('club.localhost', '/quiz', clubGrant), FULL);
    assert.deepEqual(await ask('other.localhost', '/quiz', clubGrant), REFUSED, 'the same key, another site');
    assert.deepEqual(await ask('other.localhost', '/quiz', await grantFor('/quiz', { site: 'other' })), FULL);
    assert.deepEqual(await ask('preview.club.localhost', '/quiz', clubGrant), PUBLIC);
    assert.doesNotMatch(logged.join('\n'), /FOLIWAKE_READER_KEYS/);
  });
  const one = JSON.stringify({ club: entryWith([publicKey]), 'typed-wrong': entryWith([publicKey]) });
  await served({ configFile, readerKeys: one }, async ({ ask, logged }) => {
    assert.deepEqual(await ask('club.localhost', '/quiz', clubGrant), FULL);
    assert.deepEqual(await ask('other.localhost', '/quiz', clubGrant), PUBLIC);
    const told = logged.filter((line) => line.includes('FOLIWAKE_READER_KEYS'));
    assert.deepEqual(told, ['Sites: FOLIWAKE_READER_KEYS has keys for "typed-wrong", which is no site here.']);
  });
});

test('a rotation: both keys, then the new one alone; a removed key opens nothing after the start', async (t) => {
  const configFile = await twoClubs(t);
  const claims = claimsOf('/quiz', { site: 'club' });
  const byNew = await signed(claims);
  const byOld = await signed(claims, { privateJwk: previous.privateJwk, header: { kid: previous.publicJwk.kid } });
  for (const [keys, ofOld, ofNew] of [
    [[previous.publicJwk], FULL, REFUSED],
    [[previous.publicJwk, current.publicJwk], FULL, FULL],
    [[current.publicJwk], REFUSED, FULL],
  ]) {
    await served({ configFile, readerKeys: settingOf(entryWith(keys)) }, async ({ ask }) => {
      assert.deepEqual(
        [await ask('club.localhost', '/quiz', byOld), await ask('club.localhost', '/quiz', byNew)],
        [ofOld, ofNew],
      );
    });
  }
});

test('the origins of a server do not start with a value that cannot be used', async (t) => {
  const configFile = await twoClubs(t);
  const readerKeys = settingOf(entryWith([current.privateJwk]));
  await assert.rejects(startOriginSet({ configFile, log() {}, readerKeys }), SettingsError);
});
