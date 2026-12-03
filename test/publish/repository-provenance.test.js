// P4M-02: repository identity in code provenance.
// init/prepareCode record `source_repository`; promotion and code rollback
// reuse it without the checkout; code IDs and older records are unchanged.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { canonicalBytes } from '../../dist/shared/canonical.js';
import { RepositoryError } from '../../dist/sites/repository.js';
import { createSiteContext } from '../../dist/sites/context.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, dbIn, editFile, git, makeWorkspace, open, readJson, writes } from './helpers.js';
import { makeProject } from './sites-helpers.js';

after(cleanupAll);

const REMOTE = { mode: 'remote', identity: 'github.com/example/a' };

test('prepareCode records source_repository on the operation, provenance record and SQLite; code ID unchanged', async () => {
  const ws = await makeWorkspace();
  const sha = git(ws, 'rev-parse', 'HEAD');
  const plain = await open(ws, createMemoryStore(), { dbPath: dbIn(ws, 'plain.sqlite') });
  const without = await plain.prepareCode();
  assert.equal(without.sourceRepository, undefined);

  const store = createMemoryStore();
  const publisher = await open(ws, store);
  const prepared = await publisher.prepareCode({ repository: REMOTE });
  assert.equal(prepared.state, 'done');
  assert.equal(prepared.codeRelease, without.codeRelease, 'content-addressed code ID does not include the repository');
  assert.deepEqual(prepared.sourceRepository, REMOTE);
  assert.deepEqual(await readJson(store, `code-provenance/${prepared.codeRelease}/${sha}.json`), {
    schema: 'code-provenance/1',
    code_release: prepared.codeRelease,
    source_revision: `git:${sha}`,
    source_repository: REMOTE,
  });
  const op = (await publisher.status()).operations.find((o) => o.kind === 'code_prepare');
  assert.deepEqual(op.source_repository, REMOTE);
  plain.close();
  publisher.close();
});

test('init records source_repository on the first site release; promotion and code rollback reuse recorded provenance', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const publisher = await open(ws, store, { repository: REMOTE });
  const init = await publisher.init();
  assert.deepEqual(init.sourceRepository, REMOTE);
  const first = await readJson(store, `site-releases/${init.siteRelease}.json`);
  assert.deepEqual(first.source_repository, REMOTE);

  await editFile(ws, 'styles/styles.css', (t) => `${t}\n/* v2 */\n`);
  commitCode(ws, 'v2');
  const prepared = await publisher.prepareCode();
  assert.deepEqual(prepared.sourceRepository, REMOTE);
  publisher.close();

  // A fresh database and no repository option: provenance comes from the store record.
  const fresh = await open(ws, store, { dbPath: dbIn(ws, 'fresh.sqlite') });
  const promoted = await fresh.promoteCode({ codeRelease: prepared.codeRelease, sourceRevision: prepared.sourceRevision });
  assert.ok(['committed', 'done'].includes(promoted.state), JSON.stringify(promoted));
  assert.deepEqual(promoted.sourceRepository, REMOTE);
  assert.deepEqual((await readJson(store, `site-releases/${promoted.siteRelease}.json`)).source_repository, REMOTE);

  const rolled = await fresh.rollbackCode({ to: init.codeRelease });
  assert.ok(['committed', 'done'].includes(rolled.state), JSON.stringify(rolled));
  assert.deepEqual(rolled.sourceRepository, REMOTE);
  const sr = await readJson(store, `site-releases/${rolled.siteRelease}.json`);
  assert.deepEqual(sr.source_repository, REMOTE);
  assert.equal(sr.source_revision, init.sourceRevision);
  fresh.close();
});

test('an older provenance record for the same (code, SHA) is kept as is; preparation still succeeds', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const legacy = await open(ws, store, { dbPath: dbIn(ws, 'legacy.sqlite') });
  const before = await legacy.prepareCode();
  legacy.close();
  const sha = before.sourceRevision.slice(4);
  const key = `code-provenance/${before.codeRelease}/${sha}.json`;
  const bytes = (await store.get(key)).body;

  const publisher = await open(ws, store);
  const again = await publisher.prepareCode({ repository: REMOTE });
  assert.equal(again.state, 'done', JSON.stringify(again));
  assert.ok((await store.get(key)).body.equals(bytes), 'immutable record not rewritten');
  assert.deepEqual(canonicalBytes(await readJson(store, key)), bytes);
  publisher.close();
});

test('malformed repository or a failing repository check writes nothing', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  const bad = await publisher.prepareCode({ repository: { mode: 'remote' } });
  assert.equal(bad.code, 'PUBLISH_BAD_REQUEST');
  assert.deepEqual(writes(store), []);
  publisher.close();

  const failing = await open(ws, store, {
    dbPath: dbIn(ws, 'b.sqlite'),
    repository: async () => {
      throw new RepositoryError('CODE_REPOSITORY_MISMATCH', 'The checkout points at github.com/x/y, but the site is bound to github.com/example/a. Nothing was uploaded.');
    },
  });
  const refused = await failing.init();
  assert.equal(refused.state, 'failed');
  assert.equal(refused.code, 'CODE_REPOSITORY_MISMATCH');
  const prep = await failing.prepareCode();
  assert.equal(prep.code, 'CODE_REPOSITORY_MISMATCH');
  assert.deepEqual(writes(store), []);
  failing.close();
});

test('an existing older database gains the provenance column without losing rows', async () => {
  const ws = await makeWorkspace();
  const dbPath = dbIn(ws, 'old.sqlite');
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const raw = new DatabaseSync(dbPath);
  raw.exec(`CREATE TABLE code_provenance (code_release TEXT NOT NULL, source_revision TEXT NOT NULL, operation_id TEXT NOT NULL, recorded_at TEXT NOT NULL, PRIMARY KEY (code_release, source_revision));
            INSERT INTO code_provenance VALUES ('cd_${'a'.repeat(64)}', 'git:${'b'.repeat(40)}', 'op_x', '2026-01-01T00:00:00.000Z');`);
  raw.close();
  const publisher = await open(ws, createMemoryStore(), { dbPath });
  publisher.close();
  const check = new DatabaseSync(dbPath);
  const rows = check.prepare('SELECT * FROM code_provenance').all();
  check.close();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source_repository, null);
});

test('site context: remote binding recorded by init/prepare; a mismatching origin is refused before any upload', async () => {
  const project = await makeProject({ ids: ['a'], remotes: { a: 'git@github.com:example/a.git' } });
  try {
    const store = createMemoryStore();
    const ctx = await createSiteContext(project.site('a'), { store });
    assert.deepEqual(await ctx.verifyRepository(), REMOTE);
    await ctx.checkBinding({ intent: 'init' });
    const publisher = await ctx.openPublisher();
    const init = await publisher.init();
    assert.deepEqual(init.sourceRepository, REMOTE);

    git(ctx.site.codeRoot, 'remote', 'set-url', 'origin', 'https://github.com/someone/else.git');
    const from = store.log.length;
    const refused = await publisher.prepareCode();
    assert.equal(refused.code, 'CODE_REPOSITORY_MISMATCH');
    assert.deepEqual(writes(store, from), []);
    // Content publication does not need the checkout's remote.
    const published = await publisher.publish({ pages: ['help'] });
    assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
    ctx.close();
  } finally {
    await project.cleanup();
  }
});
