// Product naming: one place, one environment prefix.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { BRAND, envName, setting, stateDir } from '@foliwake/release-formats/brand';

test('the current name drives command, environment prefix and state directory', () => {
  assert.deepEqual({ ...BRAND }, { displayName: 'Foliwake', command: 'foliwake', envPrefix: 'FOLIWAKE_', stateDirName: '.foliwake' });
  assert.equal(envName('PREVIEW_TOKEN'), 'FOLIWAKE_PREVIEW_TOKEN');
  assert.equal(stateDir('/w', {}), path.resolve('/w/.foliwake'));
});

test('only the FOLIWAKE_ prefix is read', () => {
  assert.equal(setting('S3_BUCKET', { FOLIWAKE_S3_BUCKET: 'new' }), 'new');
  assert.equal(setting('S3_BUCKET', { SHAKAL_S3_BUCKET: 'old' }), undefined);
  assert.equal(stateDir('/w', { FOLIWAKE_STATE_DIR: '/state' }), '/state');
  assert.equal(setting('S3_BUCKET', {}), undefined);
});
