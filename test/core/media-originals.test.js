// The original of a catalog item, read by item and version over HTTP (docs/contracts/media-catalog.md §8, §9): the
// very bytes, only for somebody with `media.read` on the site; and what `media.resolve` answers about names.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

import { OriginalUnavailable, historyOf } from '../../dist/catalog/index.js';
import { askFor } from '../../dist/catalog/local/question.js';
import { firstRequest, projectAssetLink } from '../../dist/cli/asset-link.js';
import { siteAssetServer } from '../../dist/core/content/asset-link.js';
import { accessTestHooks } from '../../dist/core/media/access.js';
import { ciGrantOf } from '../../dist/http/ci-keys.js';
import { mediaRoutes } from '../../dist/http/media-routes.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { page } from '../catalog/asset-site.js';
import { draft as writeDraft } from '../catalog/draft-site.js';
import { OWNER, keyFor } from '../http/helpers.js';
import { fileOf, grantOf, mediaSites, newRequest, png, refusedWith } from './media-site.js';

let t;
let item;
let bytes;
let second;
const RED = { r: 200, g: 0, b: 0 };
before(async () => {
  t = await mediaSites();
  bytes = await png(700, 20, RED);
  second = await png(30, 20, RED);
  const create = { site: 'a', request: newRequest(), path: 'maps/old-town', file: await t.upload('a', bytes) };
  ({ item } = await t.author.media.create({ ...create, alt: 'The old town.' }));
  const change = { site: 'a', request: newRequest(), item: item.path, rev: item.rev };
  await t.author.media.addVersion({ ...change, file: await t.upload('a', second) });
});
after(() => t?.close());

const read = (at, { key = t.key, method = 'GET', site = 'a' } = {}) =>
  fetch(`${t.api.base}/api/sites/${site}/media/items/${at}`, {
    method,
    headers: key === null ? {} : { authorization: `Bearer ${key}` },
  });

test('each version answers its own bytes', async () => {
  for (const [n, expected] of [bytes, second].entries()) {
    const response = await read(`${item.id}/versions/${n + 1}`);
    assert.equal(response.status, 200);
    assert.equal(fileOf(Buffer.from(await response.arrayBuffer())).sha256, fileOf(expected).sha256);
    assert.equal(response.headers.get('content-disposition'), `attachment; filename="old-town-v${n + 1}.png"`);
  }
});

/** Runs `work` while the stored object of version 1 is damaged: the store itself finds that. */
async function withDamagedOriginal(work) {
  const db = new DatabaseSync(path.join(t.project.root, 'storage/site-a/foliwake-store.sqlite'));
  const { sha256 } = fileOf(bytes);
  const record = (value) =>
    db.prepare('UPDATE objects SET sha256 = ? WHERE key = ?').run(value, `private/${sha256}.png`).changes;
  try {
    assert.equal(record('0'.repeat(64)), 1);
    await work();
  } finally {
    record(sha256);
    db.close();
  }
}

test('a damaged original is missing: 404, without its key', async () => {
  await withDamagedOriginal(async () => {
    const response = await read(`${item.id}/versions/1`);
    assert.equal(response.status, 404);
    const text = await response.text();
    assert.equal(JSON.parse(text).error.code, 'MEDIA_ORIGINAL_MISSING');
    assert.doesNotMatch(text, /private/);
  });
});

const REFUSED = {
  'without a key': [() => ({ key: null }), 401, 'UNAUTHORIZED'],
  'with an unknown key': [() => ({ key: 'nonsense' }), 401, 'TOKEN_INVALID'],
  'with the key of an author extension': [
    async () => ({ key: await keyFor(t.api, OWNER, 'foliwake-extension/0.2.0') }),
    403,
    'KEY_FORBIDS',
  ],
  'on another site': [() => ({ site: 'b' }), 404, 'MEDIA_ITEM_UNKNOWN'],
  'with another method': [() => ({ method: 'DELETE' }), 400, 'BAD_REQUEST'],
};
for (const [how, [optionsOf, status, code]] of Object.entries(REFUSED)) {
  test(`${how}: ${status} ${code}`, async () => {
    const response = await read(`${item.id}/versions/1`, await optionsOf());
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, code);
  });
}

test('an unknown version, an unknown item, and one the caller may not read', async () => {
  const codeAt = async (at) => (await (await read(at)).json()).error.code;
  assert.equal(await codeAt(`${item.id}/versions/9`), 'MEDIA_VERSION_UNKNOWN');
  assert.equal(await codeAt(`as_${'0'.repeat(20)}/versions/1`), 'MEDIA_ITEM_UNKNOWN');
  accessTestHooks.refuses = ({ path }) => path.startsWith('maps/');
  try {
    assert.equal(await codeAt(`${item.id}/versions/1`), 'MEDIA_ITEM_UNKNOWN');
  } finally {
    accessTestHooks.refuses = undefined;
  }
});

test('names resolve to the current version with its size, or to the nearest names', async () => {
  const names = ['maps/old-town', `~${item.id}`, 'maps/old-tonw', 'somewhere/else/entirely'];
  const answer = (await t.author.media.resolve({ site: 'a', names })).names;
  const [byPath, byId, misspelt, far] = answer;
  assert.deepEqual(byPath.item.size, { width: 30, height: 20 });
  assert.equal(byPath.item.current.n, 2);
  assert.equal(byPath.item.alt, 'The old town.');
  assert.deepEqual(byId.item, byPath.item);
  assert.deepEqual([misspelt.item, misspelt.near], [null, ['maps/old-town']]);
  assert.deepEqual([far.item, far.near], [null, []]);
});

test('page check tells near names to a person, and none to a CI key', async () => {
  const content = path.join(t.project.root, 'a-content');
  await writeFile(path.join(content, 'm.md'), page('m', '![x](asset:maps/old-tonw)'));
  const fixFor = async (grant) => {
    const { diagnostics } = await t.as(grant).content.validate({ site: 'a', input: { kind: 'workspace' } });
    return diagnostics.find(({ code }) => code === 'CONTENT_ASSET_UNKNOWN').fix;
  };
  assert.match(await fixFor(grantOf('author')), /maps\/old-town/);
  const ci = ciGrantOf({ id: 'k', org: 'default', sites: ['a'], live: true });
  assert.doesNotMatch(await fixFor(ci), /maps\/old-town/);
});

test('a CI key may not resolve names', async () => {
  const ci = t.as(ciGrantOf({ id: 'k', org: 'default', sites: ['a'], live: true }));
  assert.equal((await refusedWith(ci.media.resolve({ site: 'a', names: ['maps/old-town'] }))).code, 'ROLE_FORBIDS');
});

/** A project folder linked to `site` a at `origin`, and who answers for it. */
async function linkedTo(origin, work) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'foliwake-linked-'));
  try {
    await mkdir(path.join(folder, '.foliwake'));
    const connection = { server: origin, site: 'a', org: 'default' };
    await writeFile(path.join(folder, '.foliwake/connection.json'), JSON.stringify(connection));
    const env = { ...process.env, FOLIWAKE_SERVER: origin, FOLIWAKE_TOKEN: t.key };
    await work((await projectAssetLink({ codeRoot: folder }, env)).server);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/**
 * The server as one that does not know `versions`: the word reaches it as another unknown field, which it refuses by
 * itself. Collects the requests.
 */
async function withOlderServer(work) {
  const requests = [];
  const older = http.createServer(async (req, res) => {
    requests.push(decodeURIComponent(req.url));
    const url = `${t.api.base}${req.url.replaceAll('versions', 'unheardOf')}`;
    const answer = await fetch(url, { headers: { authorization: req.headers.authorization } });
    res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') });
    res.end(await answer.text());
  });
  await new Promise((resolve) => older.listen(0, '127.0.0.1', resolve));
  try {
    await work(`http://127.0.0.1:${older.address().port}`, requests);
  } finally {
    await new Promise((resolve) => older.close(resolve) && older.closeAllConnections());
  }
}

const READING = { signal: new AbortController().signal, moved: () => {} };

async function joined(pieces) {
  const all = [];
  for await (const piece of await pieces) all.push(piece);
  return Buffer.concat(all);
}

test('a version in pieces, from the server as from the storage at hand', async () => {
  const project = await loadProjectConfig({ file: t.project.file });
  const own = siteAssetServer(project.sites.get('a'), true);
  const { names } = await own.resolve(['maps/old-town'], { versions: false });
  assert.ok((await joined(own.pieces(names[0].item, READING))).equals(second));
  assert.equal(await own.held(names[0].item), second.length, 'a small file of a local folder is read whole');
  await linkedTo(t.api.base, async (linked) => {
    assert.ok((await joined(linked.pieces({ id: item.id, n: 1 }, READING))).equals(bytes));
    assert.equal(await linked.held({ id: item.id, n: 1 }), 0);
  });
});

/** What a server says instead of the file, or while it sends it → what is wrong with this file alone. */
const FILE_REFUSALS = {
  busy: (res) => res.writeHead(503).end(JSON.stringify({ error: { code: 'DOWNLOADS_BUSY' } })),
  unstreamed: (res) => res.writeHead(503).end(JSON.stringify({ error: { code: 'FILE_NOT_STREAMED' } })),
  cut: (res) => {
    res.writeHead(200, { 'content-length': '9' });
    res.write('some', () => res.destroy());
  },
};
for (const [why, answer] of Object.entries(FILE_REFUSALS)) {
  test(`a file in pieces, ${why}: this file alone is missing`, async () => {
    const server = http.createServer((req, res) => answer(res));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await linkedTo(`http://127.0.0.1:${server.address().port}`, async (linked) => {
        await assert.rejects(joined(linked.pieces({ id: item.id, n: 1 }, READING)), (error) => error.why === why);
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
}

const NAMES = ['maps/old-town', 'maps/none'];
const historyIn = ({ names }) =>
  names.map(
    ({ item: found }) => found && [found.versions, found.versionsComplete].filter((told) => told !== undefined),
  );

test('the files of all versions are told when asked for, by the server as by the storage at hand', async () => {
  const files = [bytes, second].map((each, i) => ({ n: i + 1, sha256: fileOf(each).sha256, ext: 'png' }));
  const input = { site: 'a', names: NAMES };
  assert.deepEqual(historyIn(await t.author.media.resolve(input)), [[], null]);
  assert.deepEqual(historyIn(await t.author.media.resolve({ ...input, versions: true })), [[files, true], null]);
  const project = await loadProjectConfig({ file: t.project.file });
  const own = siteAssetServer(project.sites.get('a'), true);
  await linkedTo(t.api.base, async (linked) => {
    for (const server of [own, linked]) {
      assert.deepEqual(historyIn(await server.resolve(NAMES, { versions: true })), [[files, true], null]);
      assert.deepEqual(historyIn(await server.resolve(NAMES, { versions: false })), [[], null]);
    }
  });
});

test('one answer tells at most 50 versions of an item, says so, and has a repeated name once', async () => {
  const versions = Array.from({ length: 51 }, (_, i) => ({ n: i + 1, sha256: `${i}`, ext: 'png' }));
  for (const [count, complete] of Object.entries({ 50: true, 51: false })) {
    const told = historyOf({ versions: versions.slice(0, count) });
    assert.deepEqual([told.versions.length, told.versionsComplete], [50, complete]);
    assert.equal(told.versions.at(-1).n, Number(count), 'the newest ones');
  }
  const names = Array(200).fill('maps/old-town');
  const { names: answers } = await t.author.media.resolve({ site: 'a', names, versions: true });
  assert.equal(answers.length, 1);
});

const asked = (source, names = NAMES) => askFor(source, { names, versions: true }, Date.now);

test('an answer that ends inside a picture is about this picture alone', async () => {
  const cut = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '10' });
    res.write('half', () => res.destroy());
  });
  await new Promise((resolve) => cut.listen(0, '127.0.0.1', resolve));
  try {
    await linkedTo(`http://127.0.0.1:${cut.address().port}`, async (server) => {
      const lost = (error) => error instanceof OriginalUnavailable && error.why === 'cut';
      await assert.rejects(server.original({ id: item.id, n: 1 }), lost);
    });
  } finally {
    cut.closeAllConnections();
    cut.close();
  }
});

test('an older server refuses the question for versions and is asked once more without it', async () => {
  await withOlderServer((origin, requests) =>
    linkedTo(origin, async (server) => {
      const answer = await asked(async () => ({ kind: 'server', server }));
      const items = [...answer.names.values()].map((named) => named.item);
      assert.deepEqual([items[0].id, items[0].versions, items[1]], [item.id, undefined, null]);
      assert.deepEqual(
        requests.map((url) => url.includes('versions')),
        [true, false],
      );
    }),
  );
});

test('a folder linked anew while an older server refuses versions: it is not asked again', async () => {
  await withOlderServer((origin, requests) =>
    linkedTo(origin, async (server) => {
      let looks = 0;
      const other = { ...server, signIn: 'another site', resolve: () => assert.fail('part of an answer is kept') };
      const answer = await asked(async () => ({ kind: 'server', server: (looks += 1) === 1 ? server : other }));
      assert.equal(answer.kind, 'untold');
      assert.match(answer.note.message, /changed meanwhile/);
      assert.equal(requests.length, 1);
    }),
  );
});

test('a question that is wrong for another reason is refused as itself, and once', async () => {
  let requests = 0;
  const count = http.createServer(async (req, res) => {
    requests += 1;
    const answer = await fetch(`${t.api.base}${req.url}`, { headers: { authorization: req.headers.authorization } });
    res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') }).end(await answer.text());
  });
  await new Promise((resolve) => count.listen(0, '127.0.0.1', resolve));
  try {
    await linkedTo(`http://127.0.0.1:${count.address().port}`, async (server) => {
      const refused = server.resolve(['Not A Name'], { versions: true });
      await assert.rejects(refused, ({ coreError }) => coreError?.code === 'INVALID_INPUT');
      assert.equal(requests, 1);
    });
  } finally {
    count.closeAllConnections();
    count.close();
  }
});

test('page check of a site with a draft for a name knows only the catalog', async () => {
  const project = await loadProjectConfig({ file: t.project.file });
  await writeDraft(project.sites.get('a').codeRoot, 'maps/drawn.png', bytes);
  const at = path.join(t.project.root, 'a-content/drawn.md');
  await writeFile(at, page('drawn', '![x](asset:maps/drawn)'));
  try {
    const { diagnostics } = await t.author.content.validate({ site: 'a', input: { kind: 'workspace' } });
    const codes = diagnostics.filter(({ file }) => file.endsWith('drawn.md')).map(({ code }) => code);
    assert.deepEqual(codes, ['CONTENT_ASSET_UNKNOWN']);
  } finally {
    await rm(at);
  }
});

test('a folder that names two hundred long paths asks in requests the server reads', async () => {
  const long = (n) => Array.from({ length: 9 }, () => `${n}`.padStart(19, 'x')).join('/');
  const names = ['maps/old-town', ...Array.from({ length: 200 }, (_, n) => long(n))];
  assert.ok(firstRequest(names).length < names.length);
  assert.deepEqual(firstRequest(['x'.repeat(9000), 'y']), ['x'.repeat(9000)]);
  const folder = await mkdtemp(path.join(os.tmpdir(), 'foliwake-linked-'));
  try {
    await mkdir(path.join(folder, '.foliwake'));
    const connection = { server: t.api.base, site: 'a', org: 'default' };
    await writeFile(path.join(folder, '.foliwake/connection.json'), JSON.stringify(connection));
    const env = { ...process.env, FOLIWAKE_SERVER: t.api.base, FOLIWAKE_TOKEN: t.key };
    const { server } = await projectAssetLink({ codeRoot: folder }, env);
    const answer = await askFor(async () => ({ kind: 'server', server }), { names }, Date.now);
    assert.deepEqual([...answer.names.keys()], names);
    assert.equal(answer.names.get('maps/old-town').item.id, item.id);
    const refused = await projectAssetLink({ codeRoot: folder }, { ...env, FOLIWAKE_TOKEN: 'fwk_revoked' });
    await assert.rejects(refused.server.resolve(['maps/old-town'], { versions: false }));
    // Only a lost file is about one picture; a refusal is about all of them.
    const isAboutSite = (error) => !(error instanceof OriginalUnavailable);
    const version = { id: item.id, n: 1, version: {} };
    await assert.rejects(refused.server.original(version), isAboutSite);
    await assert.rejects(server.original({ ...version, n: 9 }), isAboutSite);
    await assert.rejects(refused.server.pieces(version, READING), isAboutSite);
    await assert.rejects(server.pieces({ ...version, n: 9 }, READING), isAboutSite);
    await withDamagedOriginal(async () => {
      await assert.rejects(server.original(version), ({ why }) => why === 'missing');
      await assert.rejects(server.pieces(version, READING), ({ why }) => why === 'missing');
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('the limit of requests counts a key, not its account', async () => {
  const asked = async (handle, token) => {
    const response = new Writable({ write: (chunk, encoding, done) => done() });
    Object.assign(response, { setHeader() {}, setTimeout() {}, writeHead: (status) => (response.status = status) });
    const req = { method: 'GET', complete: true, headers: { authorization: `Bearer ${token}` } };
    await handle(req, response, `/api/sites/a/media/items/${item.id}/versions/1`);
    return response.status ?? response.statusCode;
  };
  const handle = mediaRoutes({ runtime: t.runtime, grantOf: () => grantOf('author'), perMinute: 2 });
  assert.deepEqual([await asked(handle, 'one'), await asked(handle, 'one')], [200, 200]);
  assert.equal(await asked(handle, 'one'), 429);
  assert.equal(await asked(handle, 'two'), 200);
});
