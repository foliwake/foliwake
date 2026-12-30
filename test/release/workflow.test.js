// The workflows of a release: what starts them, which rights each job has, and that no other way leads to an image name
// of a release. The logic itself is in tools/release.mjs (release.test.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import YAML from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FOLDER = path.join(ROOT, '.github/workflows');
const workflow = (name) => YAML.parse(readFileSync(path.join(FOLDER, name), 'utf8'));
const release = workflow('release.yml');
const image = workflow('docker-image.yml');
const stepsWith = (job, text) => job.steps.filter((step) => (step.run ?? '').includes(text));

describe('release.yml', () => {
  test('only a change of CHANGELOG.md on main starts it, and no waiting run is dropped', () => {
    assert.deepEqual(release.on, { push: { branches: ['main'], paths: ['CHANGELOG.md'] } });
    assert.deepEqual(release.concurrency, { group: 'engine-release', queue: 'max' });
    assert.equal(release.jobs.check.if, "vars.IMAGE_PUBLISH_ENABLED == 'true'");
  });

  test('nothing after the check runs without a number, and nothing is published without a person', () => {
    const { tests, candidate, publish } = release.jobs;
    assert.equal(tests.if, "needs.check.outputs.number != '' && needs.check.outputs.digest == ''");
    assert.equal(tests.uses, './.github/workflows/tests.yml');
    assert.deepEqual([tests.needs, candidate.needs, candidate.if], ['check', ['check', 'tests'], undefined]);
    assert.equal(publish.environment, 'engine-release');
    assert.match(publish.if, /^!cancelled\(\) && needs\.check\.outputs\.number != ''/);
    assert.match(publish.if, /needs\.check\.outputs\.digest != '' \|\| needs\.candidate\.result == 'success'/);
    for (const part of ['number', 'commit', 'digest']) assert.match(publish.name, new RegExp(`outputs\\.${part}`));
  });

  test('only the job that a person approves may write tags, releases and attestations', () => {
    const { check, tests, candidate, publish } = release.jobs;
    assert.deepEqual(release.permissions, {});
    assert.deepEqual(check.permissions, { contents: 'read', actions: 'read' });
    assert.deepEqual(tests.permissions, { contents: 'read' });
    assert.deepEqual(candidate.permissions, { contents: 'read', packages: 'write' });
    const all = { actions: 'read', attestations: 'write', contents: 'write', 'id-token': 'write', packages: 'write' };
    assert.deepEqual(publish.permissions, all);
    for (const { steps = [] } of Object.values(release.jobs)) {
      for (const { uses, with: given } of steps.filter((step) => step.uses)) {
        assert.match(uses, /^[\w-]+\/[\w-]+@[0-9a-f]{40}$/, `${uses} pinned by commit`);
        if (uses.startsWith('actions/checkout@')) {
          assert.deepEqual([given['persist-credentials'], given['fetch-depth']], [false, 0]);
        }
      }
    }
  });

  test('the candidate is built once, for both platforms, and pushed without a name; then it is tried', () => {
    const { steps } = release.jobs.candidate;
    const builds = steps.filter(({ uses = '' }) => uses.startsWith('docker/build-push-action@'));
    assert.equal(builds.length, 1);
    const { platforms, outputs, tags, push, 'build-args': args } = builds[0].with;
    assert.equal(platforms, 'linux/amd64,linux/arm64');
    assert.match(outputs, /push-by-digest=true,name-canonical=true,push=true$/);
    assert.deepEqual([tags, push, args], [undefined, undefined, '${{ steps.engine.outputs.arguments }}']);
    const smoke = stepsWith(release.jobs.candidate, 'smoke-test.mjs "ghcr.io/foliwake/foliwake@$DIGEST"');
    assert.equal(smoke.length, 2);
    assert.match(smoke[1].run, /@foliwake\/cli@latest/);
  });

  test('tag and image name, attestation, release page and moving names, in this order', () => {
    const { steps } = release.jobs.publish;
    const at = (found) => steps.findIndex(found);
    const order = [
      at(({ run = '' }) => run.includes('release.mjs publish-image')),
      at(({ uses = '' }) => uses.startsWith('actions/attest@')),
      at(({ run = '' }) => run.includes('release.mjs publish-release')),
    ];
    assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2], order.join());
    assert.equal(order[2], steps.length - 1);
  });
});

describe('no other way to a release', () => {
  test('docker-image.yml has no tag trigger, publishes only pushes to main, and names no release', () => {
    assert.deepEqual(image.on.push, { branches: ['main'] });
    assert.match(image.jobs.publish.if, /^github\.event_name == 'push' && /);
    assert.equal(image.on.workflow_dispatch, null, 'a start by hand has no input, and only builds');
    const { tags, flavor } = image.jobs.publish.steps.find(({ id }) => id === 'meta').with;
    assert.deepEqual([tags, flavor], ['type=sha,prefix=sha-,format=short', 'latest=false']);
    assert.equal(stepsWith(image.jobs.publish, 'release.mjs move-main "$DIGEST"').length, 1);
  });

  test('no other workflow may write packages, and none is started by a tag', () => {
    for (const name of readdirSync(FOLDER)) {
      const { on, jobs } = workflow(name);
      assert.equal(on.push?.tags, undefined, name);
      if (['release.yml', 'docker-image.yml'].includes(name)) continue;
      for (const job of Object.values(jobs)) assert.notEqual(job.permissions?.packages, 'write', name);
    }
  });

  test('tests.yml called by a release has a group of its own, so another run does not end it', () => {
    const { on, concurrency } = workflow('tests.yml');
    assert.ok('workflow_call' in on);
    assert.equal(concurrency.group, "tests-${{ github.event_name == 'push' && github.run_id || github.ref }}");
  });

  test('the script writes only in a workflow of a push to main', () => {
    const digest = `sha256:${'0'.repeat(64)}`;
    const right = { GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push' };
    const wrong = [
      {},
      { ...right, GITHUB_ACTIONS: '' },
      { ...right, GITHUB_REF: 'refs/heads/feature' },
      { ...right, GITHUB_REF: 'refs/tags/v9.8.7' },
      { ...right, GITHUB_EVENT_NAME: 'workflow_dispatch' },
    ];
    for (const env of wrong) {
      for (const command of ['publish-image', 'publish-release', 'move-main']) {
        const args = [path.join(ROOT, 'tools/release.mjs'), command, digest];
        const run = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 20_000 });
        assert.equal(run.status, 1);
        assert.match(run.stderr, /^::error::Only the workflow of a push to main publishes\.$/m);
      }
    }
  });
});
