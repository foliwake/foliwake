// Writes to the site database (src/sites/site-writes.ts): validated as a whole
// registry, applied only at the revision the writer read. Two processes are two
// connections to the same file here.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { SiteWriteError, writeSites } from '../../dist/sites/site-writes.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { closeSiteStores, serverDatabaseFile } from '../../dist/sites/store/open.js';
import { hostedServer, plainSite } from './sites-database-helpers.js';

after(() => closeSiteStores());

async function server() {
  const { file, env } = await hostedServer();
  const db = serverDatabaseFile(file);
  return { file, env, a: new SqliteSiteStore(db), b: new SqliteSiteStore(db) };
}

const edit = async (store, id, change) => {
  const site = await store.get(id);
  return { id, entry: change(structuredClone(site.entry)), expect: { revision: site.revision } };
};

test('two writers of one site at the same revision: one wins, the other gets SITE_CONFLICT; the history has both steps', async () => {
  const { file, env, a, b } = await server();
  const first = await edit(a, 'gadget', (entry) => ({ ...entry, media: { resize: 'engine' } }));
  const second = await edit(b, 'gadget', (entry) => ({ ...entry, previewTokenEnv: 'GADGET_OTHER_TOKEN' }));
  const results = await Promise.allSettled([
    writeSites({ configFile: file, store: a, writes: [first], actor: 'account:a', action: 'update', env }),
    writeSites({ configFile: file, store: b, writes: [second], actor: 'account:b', action: 'update', env }),
  ]);
  const won = results.filter((r) => r.status === 'fulfilled');
  const lost = results.filter((r) => r.status === 'rejected');
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.ok(lost[0].reason instanceof SiteWriteError);
  assert.equal(lost[0].reason.code, 'SITE_CONFLICT');
  assert.equal(lost[0].reason.currentRevision, 2);
  const history = await a.history('gadget', 10);
  assert.deepEqual(history.map((h) => [h.revision, h.action]), [[2, 'update'], [1, 'create']]);
  assert.equal(await a.revision(), 2);
});

test('writers of two sites at once: both land (the second validates again on the moved store)', async () => {
  const { file, env, a, b } = await server();
  const results = await Promise.all([
    writeSites({ configFile: file, store: a, writes: [await edit(a, 'ultra', (e) => ({ ...e, previewTokenEnv: 'ULTRA_TOKEN_2' }))], actor: 'a', action: 'update', env }),
    writeSites({ configFile: file, store: b, writes: [await edit(b, 'gadget', (e) => ({ ...e, previewTokenEnv: 'GADGET_TOKEN_2' }))], actor: 'b', action: 'update', env }),
  ]);
  assert.deepEqual(results.map((r) => Object.values(r.sites)[0]).sort(), [2, 2]);
  assert.equal(await a.revision(), 3);
});

test('two new sites claiming one live host at once: the registry rules stop the second', async () => {
  const { file, env, a, b } = await server();
  const write = (store, id) => writeSites({ configFile: file, store, writes: [{ id, entry: plainSite(id, { liveAliases: ['shop.example.test'] }), expect: { absent: true } }], actor: id, action: 'create', env });
  const results = await Promise.allSettled([write(a, 'one'), write(b, 'two')]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const refused = results.find((r) => r.status === 'rejected').reason;
  assert.equal(refused.name, 'ConfigError');
  assert.ok(refused.problems.some((p) => /shop\.example\.test is assigned to both/.test(p)), refused.problems.join('\n'));
});

test('refused before anything is written: a secret value in a credential field, a changed id, an unknown or existing site', async () => {
  const { file, env, a } = await server();
  const secret = await edit(a, 'ultra', (e) => ({ ...e, storage: { ...e.storage, accessKeyEnv: 'AKIA-not-a-variable-name' } }));
  await assert.rejects(writeSites({ configFile: file, store: a, writes: [secret], actor: 'x', action: 'update', env }), (error) => error.name === 'ConfigError' && error.problems.some((p) => /NAME|environment variable name/.test(p)));
  const own = await edit(a, 'ultra', (e) => ({ ...e, previewTokenEnv: 'FOLIWAKE_TOKEN' }));
  await assert.rejects(writeSites({ configFile: file, store: a, writes: [own], actor: 'x', action: 'update', env }), (error) => error.problems.some((p) => /Foliwake's own variables/.test(p)));
  await assert.rejects(writeSites({ configFile: file, store: a, writes: [{ id: 'ultra', entry: { ...(await a.get('ultra')).entry, id: 'other' }, expect: { revision: 1 } }], actor: 'x', action: 'update', env }), { code: 'SITE_ID_MISMATCH' });
  await assert.rejects(writeSites({ configFile: file, store: a, writes: [{ id: 'nope', entry: plainSite('nope'), expect: { revision: 1 } }], actor: 'x', action: 'update', env }), { code: 'SITE_UNKNOWN' });
  await assert.rejects(writeSites({ configFile: file, store: a, writes: [{ id: 'ultra', entry: plainSite('ultra'), expect: { absent: true } }], actor: 'x', action: 'create', env }), { code: 'SITE_EXISTS' });
  assert.equal(await a.revision(), 1, 'nothing was written');
});

test('the folder of draft pictures is of a project file: a site in the database does not take it', async () => {
  const { file, env, a } = await server();
  const write = await edit(a, 'gadget', (entry) => ({ ...entry, draftPicturesDir: '../drafts' }));
  await assert.rejects(
    writeSites({ configFile: file, store: a, writes: [write], actor: 'account:a', action: 'update', env }),
    /"draftPicturesDir" is a setting of a project file .* a server does not keep it/,
  );
});
