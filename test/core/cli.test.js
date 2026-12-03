// `foliwake site status` and `whoami` through the real CLI and the local store.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createS3Store } from '../../dist/store/index.js';
import { SKIP_STORE, createAcceptanceEnv } from '../acceptance/helpers.js';

describe('commands over core', { skip: SKIP_STORE }, () => {
  let acc;

  before(async () => {
    acc = await createAcceptanceEnv();
    assert.equal((await acc.cli('code', 'prepare')).code, 0);
  });
  after(() => acc?.dispose());

  test('whoami: the operator of this installation', async () => {
    assert.deepEqual(await acc.cliJson('whoami'), { server: null, principal: 'operator:cli', installation: true, memberships: [] });
    assert.match((await acc.cli('whoami')).stdout, /^Principal +operator:cli$/m);
  });

  test('site status: text for people, core’s answer for --json', async () => {
    const text = await acc.cli('site', 'status');
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /^Site +local$/m);
    assert.match(text.stdout, /^Live +release 1 /m);
    const json = await acc.cliJson('site', 'status');
    assert.equal(json.site, 'local');
    assert.equal(json.org, 'default');
    assert.equal(json.live.generation, 1);
    assert.doesNotMatch(JSON.stringify(json), new RegExp(acc.config.store.bucket));
  });

  test('--input is checked by the operation’s schema', async () => {
    assert.equal((await acc.cliJson('site', 'status', '--input', '{"site":"local"}')).site, 'local');
    const bad = await acc.cli('site', 'status', '--input', '{"site":"local","extra":1}');
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /INVALID_INPUT/);
  });

  test('valued and boolean flags before the command work against a real site', async () => {
    assert.equal((await acc.cliJson('--input', '{"site":"local"}', 'site', 'status')).site, 'local');
    assert.equal((await acc.cliJson('--debug', 'site', 'status')).site, 'local');
  });

  test('the old `status` is gone; a bad flag exits 2', async () => {
    assert.equal((await acc.cli('status')).code, 2);
    assert.equal((await acc.cli('site', 'status', '--bogus')).code, 2);
  });

  test('a core failure exits 1; with --json the error is JSON, without the bucket', async () => {
    const store = createS3Store(acc.config.store);
    const live = await store.get('refs/live.json');
    assert.equal((await store.putIfMatch('refs/live.json', Buffer.from('not json'), live.token)).status, 'ok');
    const text = await acc.cli('site', 'status');
    assert.equal(text.code, 1);
    assert.match(text.stderr, /INTERNAL/);
    const json = await acc.cli('site', 'status', '--json');
    assert.equal(json.code, 1);
    assert.equal(JSON.parse(json.stdout).error.code, 'INTERNAL');
    assert.doesNotMatch(json.stdout + text.stderr, new RegExp(acc.config.store.bucket));
  });
});
