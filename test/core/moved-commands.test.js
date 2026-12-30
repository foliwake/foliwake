// The commands moved onto core last (code, branch writes, site adopt, source adopt-pages) through
// the real CLI and the local store: their operations, expectations, refusals and exit codes.
// The full code and branch walk-through is test/acceptance/phase-4.test.js.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { SKIP_STORE, createAcceptanceEnv } from '../acceptance/helpers.js';

const SR0 = `sr_${'0'.repeat(32)}`;

describe('moved commands over core', { skip: SKIP_STORE }, () => {
  let acc;
  let live;
  let codeA;
  let codeB;

  before(async () => {
    acc = await createAcceptanceEnv();
    assert.equal((await acc.cli('code', 'prepare')).code, 0, 'release 1');
    assert.equal((await acc.cli('publish', 'home')).code, 0);
    ({ site_release: live, code_release: codeA } = (await acc.cliJson('site', 'status')).live);
  });
  after(() => acc?.dispose());

  test('code prepare: an operation that changes nothing live; the same commit again is the same release', async () => {
    await acc.workspace.write('styles/styles.css', `${await acc.workspace.read('styles/styles.css')}\n/* code B */\n`);
    const sha = await acc.workspace.commit('code B');
    const operation = await acc.cliJson('code', 'prepare');
    assert.deepEqual([operation.kind, operation.state, operation.delivery], ['code.prepare', 'succeeded', undefined]);
    assert.equal(operation.result.sourceRevision, `git:${sha}`);
    codeB = operation.result.codeRelease;
    assert.notEqual(codeB, codeA);
    const text = await acc.cli('code', 'prepare');
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, new RegExp(`^Prepared ${codeB} from git:${sha}\\. Identical code was already prepared\\.$`, 'm'));
    assert.match(text.stdout, /Live is unchanged\./);
    assert.doesNotMatch(JSON.stringify(operation), new RegExp(acc.config.store.bucket));
    assert.equal((await acc.cliJson('site', 'status')).live.site_release, live);
  });

  test('code release and code rollback: no expectation is exit 2; a stale one is refused, exit 1, nothing changed', async () => {
    const missing = await acc.cli('code', 'release', codeB);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /--expect <sr_…>.*--latest-live/s);
    for (const args of [['code', 'release', codeB], ['code', 'rollback', codeA, '--yes']]) {
      const stale = await acc.cli(...args, '--expect', SR0, '--json');
      assert.equal(stale.code, 1, args.join(' '));
      const operation = JSON.parse(stale.stdout);
      assert.deepEqual([operation.state, operation.error.code, operation.error.category], ['failed', 'PUBLISH_SUPERSEDED', 'conflict']);
    }
    assert.equal((await acc.cliJson('site', 'status')).live.site_release, live);
    const released = await acc.cli('code', 'release', codeB, '--expect', live);
    assert.equal(released.code, 0, released.stdout + released.stderr);
    assert.match(released.stdout, new RegExp(`^Released ${codeB} as live code \\(sr_[0-9a-f]{32}, generation 3\\)\\.`, 'm'));
    const back = await acc.cliJson('code', 'rollback', codeA, '--latest-live', '--yes');
    assert.deepEqual([back.kind, back.state, back.result.state, back.result.codeRelease], ['code.rollback', 'succeeded', 'done', codeA]);
  });

  test('branch update --code: the commit it was prepared from is found; the selection is expected', async () => {
    const created = await acc.cliJson('branch', 'update', 'feature/b', '--code', codeB, '--expect', 'none');
    assert.deepEqual([created.state, created.result.state, created.result.codeRelease], ['succeeded', 'done', codeB]);
    assert.deepEqual(created.steps, [{ name: 'select', state: 'succeeded' }]);
    assert.match(created.result.sourceRevision, /^git:[0-9a-f]{40}$/);
    assert.match(created.result.selection, /^sel_[0-9a-f]{32}$/);
    const again = await acc.cli('branch', 'update', 'feature/b', '--code', codeA, '--expect', 'none', '--json');
    assert.equal(again.code, 1);
    assert.equal(JSON.parse(again.stdout).error.code, 'BRANCH_CONFLICT');
    const moved = await acc.cli('branch', 'update', 'feature/b', '--code', codeA, '--latest-selection');
    assert.equal(moved.code, 0, moved.stdout + moved.stderr);
    assert.match(moved.stdout, new RegExp(`^Branch feature/b previews ${codeA}: http`, 'm'));
    const both = await acc.cli('branch', 'update', 'feature/b', '--expect', 'none', '--sequence', '5');
    assert.equal(both.code, 2, 'one expectation at a time');
  });

  test('branch delete with a deployment sequence; an older one is superseded', async () => {
    const deleted = await acc.cliJson('branch', 'delete', 'feature/b', '--sequence', '10');
    assert.deepEqual([deleted.kind, deleted.state, deleted.result.state], ['branches.remove', 'succeeded', 'done']);
    const older = await acc.cli('branch', 'update', 'feature/b', '--code', codeB, '--sequence', '9', '--json');
    assert.equal(older.code, 1);
    assert.equal(JSON.parse(older.stdout).error.code, 'BRANCH_SUPERSEDED');
  });

  test('site adopt: a bound site is a no-op; the answer names no bucket', async () => {
    const result = await acc.cliJson('site', 'adopt');
    assert.equal(result.state, 'noop');
    assert.doesNotMatch(JSON.stringify(result), new RegExp(acc.config.store.bucket));
    assert.match((await acc.cli('site', 'adopt')).stdout, /already bound to its bucket and state; nothing changed\./);
  });

  test('source adopt-pages: the published pages without an owner; a re-run records nothing new', async () => {
    const [source] = (await acc.cliJson('source', 'list')).sources;
    const result = await acc.cliJson('source', 'adopt-pages', source.id);
    assert.deepEqual([result.source, result.accepted], [source.id, ['home']]);
    const again = await acc.cliJson('source', 'adopt-pages', source.id);
    assert.deepEqual(again.accepted, ['home'], 'the same acceptance (recorded once; the engine answers what the source owns)');
    assert.equal((await acc.cli('source', 'adopt-pages', 'nope')).code, 1);
  });

  test('the old names are gone; the server processes have full help', async () => {
    for (const old of [['code', 'promote', codeB], ['accept-ownership', '--source', 'x'], ['init']]) assert.equal((await acc.cli(...old)).code, 2, old.join(' '));
    for (const command of [['dev'], ['serve'], ['admin'], ['integration', 'serve']]) {
      const help = await acc.cli(...command, '--help');
      assert.equal(help.code, 0, command.join(' '));
      assert.match(help.stdout, /A server process, not a core operation/, command.join(' '));
      assert.match(help.stdout, /EXAMPLES/, command.join(' '));
    }
  });
});
