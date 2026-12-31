// The site setting `operationDetails` (src/operations/detail-removal/retention.ts): its bounds, checked by the loader
// for the file and for the database of sites alike, and what the command says of it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, test } from 'node:test';

import { daysOf, keepDaysInForce, operationDetailProblems } from '../../dist/operations/detail-removal/retention.js';
import { ConfigError, parseProjectConfig, selectSite } from '../../dist/sites/config.js';
import { writeSites } from '../../dist/sites/site-writes.js';
import { closeSiteStores, serverDatabaseFile } from '../../dist/sites/store/open.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { REPO, removeDir } from '../sources/helpers.js';
import { hostedServer, plainSite } from './sites-database-helpers.js';

const dirs = [];
after(async () => {
  closeSiteStores();
  await Promise.all(dirs.map(removeDir));
});

function load(operationDetails) {
  const own = { liveHosts: ['a.localhost'], previewBaseHost: 'preview.a.localhost' };
  const site = plainSite('a', { ...own, ...(operationDetails === undefined ? {} : { operationDetails }) });
  return parseProjectConfig({ raw: { version: 1, sites: [site] }, file: '/tmp/none/foliwake.config.json', env: {} });
}

test('the default is 90 days; a setting reaches the site as written', async () => {
  assert.equal(selectSite(await load(undefined), 'a').operationDetails, undefined);
  assert.deepEqual(keepDaysInForce(undefined), { value: 90, from: 'default' });
  assert.deepEqual(keepDaysInForce({}), { value: 90, from: 'default' });
  for (const keepDays of [7, 90, 3650, 'forever']) {
    assert.deepEqual(selectSite(await load({ keepDays }), 'a').operationDetails, { keepDays });
    assert.deepEqual(keepDaysInForce({ keepDays }), { value: keepDays, from: 'site' });
  }
  assert.equal(daysOf('forever'), Number.POSITIVE_INFINITY);
});

test('anything else is refused by the loader', async () => {
  const range = /"operationDetails\.keepDays" must be a whole number from 7 to 3650, or "forever"/;
  const refused = [
    [[], /"operationDetails" must be an object/],
    [null, /"operationDetails" must be an object/],
    [{ days: 90 }, /unknown key "operationDetails\.days"/],
    ...[0, 6, -1, 7.5, 3651, '90', 'Forever', null].map((keepDays) => [{ keepDays }, range]),
  ];
  for (const [value, message] of refused) {
    assert.match(operationDetailProblems(value).join('\n'), message);
    await assert.rejects(
      load(value),
      (error) => error instanceof ConfigError && message.test(error.problems.join('\n')),
    );
  }
});

test('a server: its database of sites has the same rules, and the command says what is in force', async () => {
  const { dir, file, env } = await hostedServer();
  dirs.push(dir);
  const store = new SqliteSiteStore(serverDatabaseFile(file));
  const { entry, revision } = await store.get('gadget');
  const writes = [{ id: 'gadget', entry: { ...entry, operationDetails: { keepDays: 6 } }, expect: { revision } }];
  await assert.rejects(
    writeSites({ configFile: file, store, writes, actor: 'test', action: 'update', env }),
    ConfigError,
  );
  const run = (...args) => {
    const command = ['src/cli/foliwake.js', ...args, '--config', file, '--site', 'gadget'];
    const options = { cwd: REPO, env: { ...process.env, ...env, NODE_NO_WARNINGS: '1' }, encoding: 'utf8' };
    const { status, stdout, stderr } = spawnSync(process.execPath, command, { ...options, timeout: 60_000 });
    assert.equal(status, 0, stdout + stderr);
    return stdout;
  };
  const inForce = () => JSON.parse(run('operation', 'gc', '--json')).sites[0].keepDays;
  assert.deepEqual(inForce(), { value: 90, from: 'default' });
  run('site', 'set', 'operationDetails.keepDays', 'forever');
  assert.deepEqual(inForce(), { value: 'forever', from: 'site' });
  run('site', 'set', 'operationDetails', '--unset');
  assert.deepEqual(inForce(), { value: 90, from: 'default' });
});
