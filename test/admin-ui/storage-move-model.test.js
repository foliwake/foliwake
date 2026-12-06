// Settings › Storage without a browser: the summary's words (sizes, Stored, Last check, the key variables),
// the move draft (fields per kind, the target input, the endpoint it leads to) and what a connection check
// found (outcome, headline, "To fix"), from the synthetic answers of storage-routes.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CHECKS, SUMMARIES } from './storage-routes.js';
import { importSource } from './ts-source.js';

const texts = await importSource('screens/storage/summary-texts.ts');
const draftModel = await importSource('screens/storage/move/move-draft.ts');
const checks = await importSource('screens/storage/move/check-texts.ts');

const NOON = new Date();
NOON.setHours(12, 0, 0, 0);

test('sizes and counts in an owner’s words', () => {
  assert.equal(texts.formatBytes(0), '0 bytes');
  assert.equal(texts.formatBytes(512_000), '512 KB');
  assert.equal(texts.formatBytes(2_400_000_000), '2.4 GB');
  assert.equal(texts.formatBytes(38_000_000_000), '38 GB');
  assert.equal(texts.fileCount(1), '1 file');
  assert.equal(texts.storedText(SUMMARIES.r2.usage), '3,912 files, 2.4 GB');
  assert.equal(texts.storedText({ ...SUMMARIES.r2.usage, truncated: true }), 'At least 3,912 files, 2.4 GB');
  assert.match(texts.storedText(null), /Not counted yet/);
});

test('last check: never, passed, failed to write, and by the move', () => {
  assert.equal(texts.lastCheckText(null), 'Not checked yet');
  assert.match(texts.lastCheckText(SUMMARIES.r2.lastCheck, NOON), /^Today 10:20, readable and writable$/);
  const noWrite = { ...SUMMARIES.r2.lastCheck, write: false };
  assert.match(texts.lastCheckText(noWrite, NOON), /readable, but writing failed$/);
  assert.equal(texts.lastCheckFailed(noWrite), true);
  assert.match(texts.lastCheckText({ ...SUMMARIES.r2.lastCheck, by: 'move' }, NOON), /checked by the move$/);
});

test('key variables: names and set or missing, never more; none for disk or hidden details', () => {
  const rows = texts.keyRows(SUMMARIES.r2);
  assert.deepEqual(rows, [
    { label: 'Key ID', name: 'LEARN_R2_KEY_ID', state: 'set' },
    { label: 'Secret', name: 'LEARN_R2_SECRET', state: 'set' },
  ]);
  assert.deepEqual(texts.keysVerdict(rows), { ok: true, text: 'Both set on the server' });
  assert.deepEqual(texts.keysVerdict(texts.keyRows(SUMMARIES.other)), {
    ok: false,
    text: 'The secret is not set on the server',
  });
  assert.equal(texts.keyRows(SUMMARIES.local), null);
  assert.equal(texts.keyRows(SUMMARIES.member), null);
});

const R2 = {
  ...draftModel.EMPTY_DRAFT,
  kind: 'r2',
  accountId: '4b1d9c07a2e5f86d31c0b9e7d4a2f1e9',
  bucket: 'foliwake-learn2',
  keyIdEnv: 'LEARN2_R2_KEY_ID',
  secretEnv: 'LEARN2_R2_SECRET',
};

test('the draft: fields per kind, format problems, the target input with names only', () => {
  assert.deepEqual(draftModel.FIELDS_OF.local, []);
  assert.deepEqual(draftModel.draftProblems({ ...draftModel.EMPTY_DRAFT, kind: 'local' }), {});
  assert.deepEqual(draftModel.targetOf({ ...R2, kind: 'local' }), { kind: 'local' });
  assert.deepEqual(draftModel.draftProblems(R2), {});
  assert.deepEqual(draftModel.targetOf({ ...R2, bucket: ' foliwake-learn2 ' }), {
    kind: 'r2',
    accountId: R2.accountId,
    bucket: 'foliwake-learn2',
    keyIdEnv: 'LEARN2_R2_KEY_ID',
    secretEnv: 'LEARN2_R2_SECRET',
  });
  const bad = draftModel.draftProblems({ ...R2, accountId: 'nope', secretEnv: 'lower-case', bucket: '' });
  assert.deepEqual(Object.keys(bad).sort(), ['accountId', 'bucket', 'secretEnv']);
  assert.equal(bad.bucket, 'Fill this in.');
  const other = { ...R2, kind: 'other', endpoint: 'ftp://x', region: 'us-east-1' };
  assert.match(draftModel.draftProblems(other).endpoint, /https:\/\//);
});

test('the endpoint each kind leads to, before the check resolves it', () => {
  assert.equal(draftModel.endpointPreview(R2), `https://${R2.accountId}.r2.cloudflarestorage.com`);
  assert.equal(draftModel.endpointPreview({ ...R2, accountId: '' }), null);
  assert.equal(
    draftModel.endpointPreview({ ...R2, kind: 's3', region: 'eu-west-1' }),
    'https://s3.eu-west-1.amazonaws.com',
  );
  assert.equal(draftModel.endpointPreview({ ...R2, kind: 'local' }), null);
});

test('a check counts only for the draft it ran on; core’s field problems map to fields', () => {
  assert.notEqual(draftModel.draftKey(R2), draftModel.draftKey({ ...R2, bucket: 'other-bucket' }));
  assert.equal(draftModel.draftKey(R2), draftModel.draftKey({ ...R2, bucket: 'foliwake-learn2 ' }));
  const fields = draftModel.fieldsFromCore({ 'target.keyIdEnv': 'cannot name this variable', 'target.x': 'no' });
  assert.deepEqual(Object.keys(fields), ['keyIdEnv']);
  assert.match(fields.keyIdEnv, /cannot use this variable/);
});

const context = { kind: 'r2', bucket: 'foliwake-learn2', keyIdEnv: 'LEARN2_R2_KEY_ID', secretEnv: 'LEARN2_R2_SECRET' };

test('check outcomes: pass, permission, missing variable, not empty, foreign', () => {
  assert.equal(checks.checkOutcome(CHECKS.pass), 'pass');
  assert.equal(checks.checkOutcome(CHECKS.denied), 'permission');
  assert.equal(checks.checkOutcome(CHECKS.missing), 'missing');
  assert.equal(checks.checkOutcome(CHECKS.notEmpty), 'not-empty');
  assert.equal(checks.checkOutcome(CHECKS.foreign), 'foreign');
  assert.equal(checks.checkOutcome(CHECKS.localPass), 'pass');
  const badKey = {
    ...CHECKS.denied,
    steps: [{ id: 'reach', ok: false, provider: { status: 403, code: 'InvalidAccessKeyId' } }],
  };
  assert.equal(checks.checkOutcome(badKey), 'bad-key');
});

test('a refused permission names the permission and why delete is needed', () => {
  const step = checks.failedStep(CHECKS.denied);
  assert.equal(checks.failedHeadline('permission', step), 'The key can’t delete files');
  const fix = checks.fixText('permission', step, context);
  assert.match(fix, /Object Read & Write on foliwake-learn2/);
  assert.match(fix, /clean up after a cancelled move and to reset/);
  assert.match(checks.fixText('permission', step, { ...context, kind: 's3' }), /s3:DeleteObject/);
  assert.equal(checks.providerLine(step, 'r2'), 'R2 answered 403 AccessDenied.');
});

test('a missing variable names the variable and the restart', () => {
  const names = { keyIdEnv: context.keyIdEnv, secretEnv: context.secretEnv };
  assert.deepEqual(checks.missingVariable(CHECKS.missing, names), { field: 'secretEnv', name: 'LEARN2_R2_SECRET' });
  assert.equal(checks.missingVariable(CHECKS.pass, names), null);
  assert.match(checks.fixText('missing', undefined, context), /\.env file .* restart Foliwake/);
});

test('not empty, foreign and refusals have their own words', () => {
  assert.equal(checks.failedHeadline('not-empty'), 'The bucket already holds files');
  assert.match(checks.fixText('foreign', undefined, context), /every site needs its own/);
  assert.equal(checks.refusalHeadline(CHECKS.same.error), 'This is the storage the site uses now');
  assert.equal(checks.refusalHeadline({ code: 'SOMETHING_NEW', message: 'x' }), 'The check could not run');
  assert.equal(checks.stepWord({ id: 'list', ok: null }), 'Not tried');
});
