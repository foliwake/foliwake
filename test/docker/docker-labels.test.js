// Docker labels are not trusted (src/docker/instance.ts): anyone who can reach the engine can label a
// volume or container `dev.foliwake.instance=<anything>`. A label that is not an instance name never
// becomes an instance: `remove` never deletes outside the settings folder (the name is joined into a
// path and removed recursively), and `list` and `status` never print terminal control sequences.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';

import { chooseInstance, discoverInstances } from '../../dist/docker/instance.js';
import { runRemove } from '../../dist/docker/remove.js';
import { instanceStatus, listLines, statusLines, summarize } from '../../dist/docker/report.js';
import { instanceDir, removeInstanceFiles } from '../../dist/docker/settings-files.js';
import { FakeDocker, fakeContext } from './fake-docker.js';

const cleanups = [];
after(() => cleanups.forEach((fn) => fn()));

/** A context whose settings folder is two levels inside the temporary folder, so `../../x` stays in it too. */
function context(docker) {
  const outer = fakeContext({ docker });
  cleanups.push(outer.remove);
  const config = path.join(outer.dir, 'home', 'config');
  outer.ctx.env.FOLIWAKE_CONFIG_DIR = config;
  return { ...outer, config };
}

/** A file the traversing label points at: what `rm -rf <config>/docker/../../victim` would delete. */
function victimFile(made) {
  const dir = path.join(made.config, 'docker', '..', '..', 'victim');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'keep.txt');
  writeFileSync(file, 'not Foliwake\n');
  return file;
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const ESCAPE_LABEL = 'evil\u001b]0;pwned\u0007\u001b[2J';

test('remove: resources labelled "../../victim" are no instance; nothing outside the folder is deleted', async () => {
  const docker = new FakeDocker();
  docker.addContainer({ project: 'evil', labels: { 'dev.foliwake.instance': '../../victim' } });
  docker.addVolume('evil_data', { 'dev.foliwake.instance': '../../victim', 'dev.foliwake.role': 'data' });
  const made = context(docker);
  const victim = victimFile(made);
  const chosen = await chooseInstance(made.ctx, undefined, { allowDataOnly: true }).catch((error) => error);
  // What `foliwake docker remove --yes` does with the instance it is given (keeping the data).
  if (!(chosen instanceof Error)) await runRemove(made.ctx, chosen, { yes: true }).catch(() => {});
  assert.ok(existsSync(victim), 'the file outside the settings folder is still there');
  assert.ok(chosen instanceof Error, `no instance is chosen (got ${chosen?.name})`);
  assert.match(chosen.message, /no Foliwake instance on this Docker engine/);
  assert.equal(
    docker.volumes.length + docker.containers.length,
    2,
    'the labelled container and volume are not touched',
  );
  assert.equal(
    made.err.filter((line) => line.includes('../../victim')).length,
    1,
    'the skipped label is reported once',
  );
});

test('list: labels that are not instance names are skipped and reported escaped; valid instances stay', async () => {
  const docker = new FakeDocker();
  docker.addVolume('blog_data', { 'dev.foliwake.instance': 'blog', 'dev.foliwake.role': 'data' });
  docker.addVolume('evil_data', { 'dev.foliwake.instance': ESCAPE_LABEL, 'dev.foliwake.role': 'data' });
  docker.addContainer({ project: 'evil', labels: { 'dev.foliwake.instance': '../../x' } });
  docker.addContainer({ project: 'evil2', labels: { 'dev.foliwake.instance': ESCAPE_LABEL } });
  const made = context(docker);
  const instances = await discoverInstances(made.ctx);
  assert.deepEqual(
    instances.map((instance) => instance.name),
    ['blog'],
  );
  const printed = [...listLines(instances.map(summarize)), ...made.err];
  for (const line of printed) assert.doesNotMatch(line, CONTROL, JSON.stringify(line));
  assert.ok(
    made.err.some((line) => line.includes('\\u001b]0;pwned')),
    made.err.join('\n'),
  );
  assert.equal(made.err.length, 2, 'one line per skipped label, though one of them is on a volume and a container');
});

test('status: values Docker reports are printed without control characters', async () => {
  const docker = new FakeDocker();
  const env = [`FOLIWAKE_PUBLIC_ORIGIN=http://x\u001b[2J`, `FOLIWAKE_OWNER_EMAIL=a\u009b31m@example.com`];
  docker.addContainer({ project: 'blog', env, labels: { 'dev.foliwake.cli': '1.0\u001b]0;t\u0007' } });
  const made = context(docker);
  const instance = await chooseInstance(made.ctx, 'blog');
  const lines = statusLines(await instanceStatus(made.ctx, instance));
  for (const line of lines) assert.doesNotMatch(line, CONTROL, JSON.stringify(line));
  assert.ok(
    lines.some((line) => line.includes('http://x\\u001b[2J')),
    lines.join('\n'),
  );
});

test('instanceDir and removeInstanceFiles refuse a name that leaves <config>/docker/<name>', async () => {
  const made = context(new FakeDocker());
  const victim = victimFile(made);
  for (const name of ['../../victim', '..', '.', '', 'a/b', '/abs']) {
    assert.throws(() => instanceDir(made.ctx.env, name), /cannot name an instance/, JSON.stringify(name));
  }
  await assert.rejects(removeInstanceFiles(made.ctx.env, '../../victim'), /cannot name an instance/);
  assert.ok(existsSync(victim));
  assert.equal(instanceDir(made.ctx.env, 'blog'), path.join(made.config, 'docker', 'blog'));
});
