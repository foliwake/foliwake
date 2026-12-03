// The operations of the code rollout through preview:
// who may call them, what their input must hold, and what sites.status says about new code.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { BUCKET, SECRET, coreErrorOf, emptyStatus, fakeRuntime, memberOf } from './helpers.js';

const SR = (c) => `sr_${c.repeat(32)}`;
const CD = (c) => `cd_${c.repeat(64)}`;

const MUTATIONS = {
  'migration.prepare': (core) => core.migration.prepare({ site: 'acme', code: CD('a') }),
  'migration.commit': (core) => core.migration.commit({ site: 'acme', expect: { preview: SR('a'), code: CD('a') } }),
  'channels.rollback': (core) => core.channels.rollback({ site: 'acme', to: SR('a'), expect: { live: SR('b') } }),
};

for (const [name, call] of Object.entries(MUTATIONS)) {
  test(`${name}: a grant of another organisation gets FORBIDDEN, no grant UNAUTHORIZED`, async () => {
    const { runtime } = fakeRuntime({ org: 'acme-org' });
    assert.equal((await coreErrorOf(call(createCaller(runtime, { grant: memberOf('other-org') })))).coreError.code, 'FORBIDDEN');
    assert.equal((await coreErrorOf(call(createCaller(runtime, { grant: null })))).coreError.code, 'UNAUTHORIZED');
  });
}

test('expect is required and checked for form before anything is opened', async () => {
  const core = createOperatorCaller(fakeRuntime().runtime);
  const inputs = [
    () => core.migration.commit({ site: 'acme' }),
    () => core.migration.commit({ site: 'acme', expect: { preview: SR('a') } }),
    () => core.migration.commit({ site: 'acme', expect: { preview: 'sr_1', code: CD('a') } }),
    () => core.migration.prepare({ site: 'acme', code: 'cd_1' }),
    () => core.migration.prepare({ site: 'acme', code: CD('a'), sourceRevision: 'main' }),
    () => core.migration.prepare({ site: 'acme', code: CD('a'), add: ['../x'] }),
    () => core.channels.rollback({ site: 'acme', to: SR('a') }),
    () => core.channels.rollback({ site: 'acme', to: SR('a'), expect: { live: SR('b') }, extra: 1 }),
  ];
  for (const call of inputs) assert.equal((await coreErrorOf(call())).coreError.code, 'INVALID_INPUT');
});

const liveOf = (parent, operation_kind = 'content_publish') => ({ generation: 3, site_release: SR('1'), content_release: 'cr_1', code_release: CD('1'), operation: 'op_1', committed_at: '2026-11-09T10:00:00.000Z', source_revision: null, source_repository: null, parent, operation_kind });
const row = (fields) => ({ operation_id: 'op', kind: 'preview', state: 'done', pages: [], created_at: '2026-11-09T10:00:00.000Z', message: null, site_release: null, generation: null, rollback_to: null, code_release: null, source_revision: null, source_repository: null, block_warnings: [], preview_mode: null, ...fields });
const migrationPreview = (fields = {}) => async () => ({ site_release: SR('2'), generation: 4, committed_at: '2026-11-09T11:00:00.000Z', pages: null, inputs: null, code_release: CD('2'), live_code_release: CD('1'), preview_update: 'migration', source_revision: `git:${'c'.repeat(40)}`, ...fields });

const rolloutOf = async (options) => (await createOperatorCaller(fakeRuntime(options).runtime).sites.status({ site: 'acme' })).codeRollout;

test('new code waiting in preview, the newest attempt and one step back', async () => {
  const status = () => ({
    ...emptyStatus(),
    live: liveOf(SR('0')),
    operations: [
      row({ operation_id: 'op_old', state: 'failed', created_at: '2026-11-09T09:00:00.000Z', preview_mode: 'migration', code_release: CD('9'), message: `rebuild of ${BUCKET} failed with ${SECRET}` }),
      row({ operation_id: 'op_new', created_at: '2026-11-09T11:00:00.000Z', preview_mode: 'migration', code_release: CD('2') }),
      row({ operation_id: 'op_page', created_at: '2026-11-09T12:00:00.000Z', preview_mode: 'selected' }),
    ],
  });
  const rollout = await rolloutOf({ status, previewVersion: migrationPreview() });
  assert.deepEqual(rollout.pending, { codeRelease: CD('2'), sourceRevision: `git:${'c'.repeat(40)}`, previewRelease: SR('2'), preparedAt: '2026-11-09T11:00:00.000Z', liveCodeRelease: CD('1') });
  assert.equal(rollout.lastAttempt.operationId, 'op_new');
  assert.equal(rollout.rollbackTo, SR('0'));
});

test('no implicit step back when the live release is itself a rollback, whatever the local history says', async () => {
  for (const kind of ['rollback_full', 'rollback_code']) {
    const rollout = await rolloutOf({ status: () => ({ ...emptyStatus(), live: liveOf(SR('0'), kind), operations: [] }) });
    assert.equal(rollout.rollbackTo, null, kind);
    assert.equal(rollout.liveIsRollback, true, kind);
  }
  const ordinary = await rolloutOf({ status: () => ({ ...emptyStatus(), live: liveOf(SR('0'), 'site_migration') }) });
  assert.equal(ordinary.rollbackTo, SR('0'));
  assert.equal(ordinary.liveIsRollback, false);
});

test('nothing waits when the preview holds live code or is an ordinary preview; a failed attempt is shown scrubbed', async () => {
  const status = () => ({ ...emptyStatus(), live: liveOf(null), operations: [row({ state: 'failed', preview_mode: 'migration', code_release: '/srv/private/x', message: `rebuild in ${BUCKET} with ${SECRET}` })] });
  for (const previewVersion of [migrationPreview({ code_release: CD('1') }), migrationPreview({ preview_update: undefined }), async () => null]) {
    const rollout = await rolloutOf({ status, previewVersion });
    assert.equal(rollout.pending, null);
    assert.equal(rollout.rollbackTo, null);
    assert.equal(rollout.lastAttempt.state, 'failed');
    assert.equal(rollout.lastAttempt.codeRelease, '<invalid>');
    assert.ok(!rollout.lastAttempt.message.includes(BUCKET) && !rollout.lastAttempt.message.includes(SECRET), rollout.lastAttempt.message);
  }
});
