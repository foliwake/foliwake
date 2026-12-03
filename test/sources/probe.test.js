// core sources.probe on local folders: a candidate's problems by field (nothing contacted), the
// layout of its files equal to `source mappings check` on the same documents, who may probe, and
// that nothing is written: no configuration change, no snapshot, no sync state.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { credentialProviderFor } from '../../dist/credentials/provider.js';
import { coreErrorOf, memberOf, asRole } from '../core/helpers.js';
import { makeSite, removeDir, tempDir } from './helpers.js';

const RULES = [
  { match: 'README.md', ignore: true },
  { match: '{*}[{topic}]/{lang}.md', path: '/lessons/ge/{topic}/{lang}' },
];
const dirs = [];
after(() => Promise.all(dirs.map(removeDir)));

async function writeLesson(root, file, lines) {
  const absolute = path.join(root, ...file.split('/'));
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, ['---', ...lines, '---', '', '# Lesson', ''].join('\n'));
}

/** A site with one working folder (`content`) and a lesson folder `ge` not yet a source. */
async function fixture() {
  const dir = await tempDir('probe');
  dirs.push(dir);
  await writeLesson(dir, 'content/index.md', ['id: home', 'path: /', 'title: Home']);
  await writeLesson(dir, 'ge/1. Сигналы [signals]/ru.md', ['id: signals-ru', 'title: Сигналы']);
  const georgian = 'სიგნალები';
  await writeLesson(dir, 'ge/1. Сигналы [signals]/ka.md', ['id: signals-ka', `title: ${georgian}`]);
  await writeLesson(dir, 'ge/README.md', ['id: readme', 'title: Notes']);
  await writeLesson(dir, 'ge/notes.md', ['id: notes', 'title: Notes']);
  const content = { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help'], settings: { root: './content' } };
  const site = {
    ...makeSite({ dir, sources: [content] }),
    id: 'acme',
    configFile: path.join(dir, 'foliwake.config.json'),
  };
  const runtime = {
    logDetail: () => {},
    sites: async () => [{ id: 'acme', org: 'acme', privateValues: { words: [] } }],
    siteSettings: async () => site,
    credentials: credentialProviderFor({}, { dir: null }),
  };
  return { dir, site, runtime };
}

const candidate = (extra = {}) => ({
  id: 'ge',
  plugin: 'local-markdown',
  owns: ['/lessons/ge'],
  settings: { root: './ge' },
  mappings: RULES,
  ...extra,
});

test('a candidate with problems: each at its field, nothing contacted', async () => {
  const { runtime } = await fixture();
  const probe = (c) => createOperatorCaller(runtime).sources.probe({ site: 'acme', candidate: c });
  const overlap = await probe(candidate({ owns: ['/help/ge'] }));
  assert.match(overlap.fields['sources.ge.owns'], /both own the same pages/);
  assert.equal(overlap.connection, null);
  const taken = await probe(candidate({ id: 'content' }));
  assert.match(taken.fields['sources.content.id'], /already exists/);
  // Operator settings: the installation's owner only; an organisation admin's candidate names the field.
  const withOperator = candidate({ operator: { allowPrivateHosts: ['cms.internal'] } });
  assert.deepEqual((await probe(withOperator)).fields, {});
  const membership = { org: 'acme', role: 'admin', live: false, sites: null };
  const orgAdmin = { principal: 'account:acc_x', installation: false, memberships: [membership] };
  const admin = createCaller(runtime, { grant: orgAdmin });
  const byAdmin = await admin.sources.probe({ site: 'acme', candidate: withOperator });
  assert.match(byAdmin.fields['sources.ge.operator'], /Operator-only/);
  const badRules = await probe(candidate({ mappings: [{ match: '{', path: '/x' }] }));
  assert.ok(badRules.fields['sources.ge.mappings'], JSON.stringify(badRules.fields));
});

test('the layout of the listing equals `source mappings check` on the same documents; nothing is written', async () => {
  const { dir, site, runtime } = await fixture();
  const caller = createOperatorCaller(runtime);
  const answer = await caller.sources.probe({ site: 'acme', candidate: candidate(), listing: {} });
  assert.deepEqual(answer.fields, {});
  assert.equal(answer.connection.ok, true, JSON.stringify(answer.connection));
  const rows = Object.fromEntries(answer.layout.rows.map((row) => [row.document, [row.outcome, row.pagePath]]));
  assert.deepEqual(rows, {
    '1. Сигналы [signals]/ka.md': ['page', '/lessons/ge/signals/ka'],
    '1. Сигналы [signals]/ru.md': ['page', '/lessons/ge/signals/ru'],
    'README.md': ['ignored', null],
    'notes.md': ['unmapped', null],
  });
  assert.equal(answer.layout.unmatched, 1);
  assert.deepEqual(answer.suggestions, { owns: ['/lessons'], overlaps: [] });
  // The same rules over the same folder, as a saved source: `source mappings check`.
  const saved = { ...site, sources: [...site.sources, ...makeSite({ dir, sources: [candidate()] }).sources] };
  const checkRuntime = { ...runtime, siteSettings: async () => saved };
  const check = await createOperatorCaller(checkRuntime).sources.mappingsCheck({ site: 'acme', source: 'ge' });
  for (const row of check.sources[0].documents) {
    const expected = row.outcome === 'page' ? ['page', row.after] : [row.outcome, null];
    assert.deepEqual(rows[row.document], expected, row.document);
  }
  // Nothing written: no state folder for the candidate, the site's sources unchanged.
  const state = await readdir(site.stateDir).catch(() => []);
  assert.ok(!state.includes('snapshots') && !state.includes('publisher.sqlite'), state.join(','));
  assert.deepEqual(
    site.sources.map((s) => s.id),
    ['content'],
  );
});

test('who may probe: a site admin; an author is ROLE_FORBIDS; another organisation FORBIDDEN', async () => {
  const { runtime } = await fixture();
  const input = { site: 'acme', candidate: candidate() };
  const siteAdmin = createCaller(runtime, { grant: memberOf('acme') });
  assert.equal((await siteAdmin.sources.probe({ site: 'acme', source: 'content' })).connection.ok, true);
  // A new local folder is a path on the server: the installation's (probe-tenant.test.js).
  assert.equal((await coreErrorOf(siteAdmin.sources.probe(input))).coreError.code, 'FIELD_SERVER_OWNED');
  assert.equal((await createOperatorCaller(runtime).sources.probe(input)).connection.ok, true);
  assert.equal(
    (await coreErrorOf(createCaller(runtime, { grant: asRole('acme', 'author') }).sources.probe(input))).coreError.code,
    'ROLE_FORBIDS',
  );
  assert.equal(
    (await coreErrorOf(createCaller(runtime, { grant: memberOf('other') }).sources.probe(input))).code,
    'FORBIDDEN',
  );
  assert.equal((await coreErrorOf(createCaller(runtime, { grant: null }).sources.probe(input))).code, 'UNAUTHORIZED');
  const both = await coreErrorOf(createOperatorCaller(runtime).sources.probe({ ...input, source: 'content' }));
  assert.equal(both.code, 'BAD_REQUEST');
});
