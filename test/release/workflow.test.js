// The workflows of the image and of a release: what starts them, which rights each job has and what it runs, and that
// no other way leads to an image name of a release. The logic itself is in tools/release.mjs (release.test.js).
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
const imageBuild = workflow('image-build.yml');
const IS_ON = "vars.ENGINE_IMAGES_ENABLED == 'true'";
const runsOf = ({ steps }) => steps.map(({ run }) => run).filter(Boolean);
const mayWrite = ({ permissions = {} }) => Object.values(permissions).includes('write');

describe('release.yml', () => {
  test('only a change of CHANGELOG.md on main starts it, and no waiting run is dropped', () => {
    assert.deepEqual(release.on, { push: { branches: ['main'], paths: ['CHANGELOG.md'] } });
    assert.deepEqual(release.concurrency, { group: 'engine-release', queue: 'max' });
    assert.equal(release.jobs.check.if, IS_ON);
  });

  test('without a number everything after the check is skipped, and nothing is published without a person', () => {
    const { tests, 'old-engine': oldEngine, build, candidate, try: tried, publish } = release.jobs;
    for (const job of [tests, oldEngine, build]) {
      assert.deepEqual([job.needs, job.if], ['check', "needs.check.outputs.number != ''"]);
    }
    // No condition of their own: a job that was skipped or failed before them skips them.
    assert.deepEqual([candidate.if, tried.if, publish.if], [undefined, undefined, undefined]);
    assert.deepEqual(
      [candidate.needs, tried.needs, publish.needs],
      [
        ['check', 'tests', 'old-engine', 'build'],
        ['build', 'candidate'],
        ['check', 'build', 'try'],
      ],
    );
    assert.deepEqual(
      [tests.uses, build.uses],
      ['./.github/workflows/tests.yml', './.github/workflows/image-build.yml'],
    );
    assert.equal(publish.environment, 'engine-release');
    for (const part of ['number', 'commit', 'digest']) assert.match(publish.name, new RegExp(`outputs\\.${part}`));
  });

  test('what was tested and approved goes from job to job inside the run', () => {
    const { check, candidate, try: tried, publish } = release.jobs;
    assert.equal(check.outputs.release, '${{ steps.check.outputs.release }}');
    const digest = '${{ needs.build.outputs.digest }}';
    assert.equal(imageBuild.jobs.build.outputs.digest, '${{ steps.image.outputs.digest }}');
    assert.equal(tried.env.IMAGE, `ghcr.io/foliwake/foliwake@${digest}`);
    for (const { env } of [candidate, publish]) {
      assert.deepEqual(env, { RELEASE: '${{ needs.check.outputs.release }}', DIGEST: digest });
    }
    assert.equal(image.jobs.publish.steps.at(-1).env.DIGEST, digest);
  });

  test('tag and image name, attestation, release page and moving names, in this order', () => {
    const steps = release.jobs.publish.steps.slice(-3);
    assert.equal(steps[0].run, 'node tools/release.mjs publish-image');
    assert.match(steps[1].uses, /^actions\/attest@/);
    assert.equal(steps[1].if, undefined);
    assert.equal(steps[2].run, 'node tools/release.mjs publish-release');
  });

  test('the older engine is checked out, built and tested in a job that may only read', () => {
    const { permissions, steps, 'continue-on-error': mayFail } = release.jobs['old-engine'];
    assert.deepEqual([permissions, mayFail], [{ contents: 'read' }, undefined]);
    const [candidate, older] = steps.filter(({ uses = '' }) => uses.startsWith('actions/checkout@'));
    assert.deepEqual([candidate.with.path, candidate.with.ref], ['candidate', undefined]);
    assert.deepEqual([older.with.path, older.with.ref], ['older', '${{ needs.check.outputs.older }}']);
    assert.equal(release.jobs.check.outputs.older, '${{ steps.check.outputs.older }}');
    const last = steps.at(-1);
    assert.deepEqual(
      [last.run, last['working-directory']],
      ['node tools/release.mjs old-engine ../older', 'candidate'],
    );
    assert.deepEqual(last.env, {
      COMMIT: '${{ needs.check.outputs.commit }}',
      OLDER: '${{ needs.check.outputs.older }}',
    });
    for (const step of steps) assert.deepEqual([step.if, step['continue-on-error']], [undefined, undefined]);
  });

  test('the image is tried with the command line of this checkout and with the published one', () => {
    const { strategy, steps } = release.jobs.try;
    assert.deepEqual(strategy.matrix.with, ['this checkout', 'the published command line']);
    const [own, published] = steps.filter(({ run }) => run);
    assert.equal(own.if, "matrix.with == 'this checkout'");
    assert.match(own.run, /node deploy\/docker\/smoke-test\.mjs "\$IMAGE"/);
    assert.equal(published.if, "matrix.with == 'the published command line'");
    assert.match(published.run, /@foliwake\/cli@latest[^]*node deploy\/docker\/published-cli-test\.mjs "\$IMAGE"/);
  });
});

describe('rights', () => {
  const jobs = Object.entries({ ...release.jobs, main: image.jobs.publish, imageBuild: imageBuild.jobs.build });
  const writers = jobs.filter(([, job]) => mayWrite(job));

  test('only the jobs that send an image or publish may write, and only the approved one more than packages', () => {
    for (const { permissions } of [release, image, imageBuild]) assert.deepEqual(permissions, {});
    const rights = Object.fromEntries(writers.map(([name, { permissions }]) => [name, permissions]));
    const packages = { contents: 'read', packages: 'write' };
    const all = { actions: 'read', attestations: 'write', contents: 'write', 'id-token': 'write', packages: 'write' };
    assert.deepEqual(rights, { candidate: packages, publish: all, main: packages });
  });

  test('a job that may write runs the release script and actions of GitHub, nothing else', () => {
    for (const [name, job] of writers) {
      for (const run of runsOf(job))
        assert.match(run, /^node tools\/release\.mjs [a-z-]+( "\$RUNNER_TEMP\/image")?$/, name);
      for (const { uses } of job.steps.filter((step) => step.uses)) assert.match(uses, /^actions\//, name);
    }
  });

  test('no job signs in to the registry, and every action is pinned by its commit', () => {
    for (const [name, { steps = [] }] of jobs) {
      for (const { uses, with: given } of steps.filter((step) => step.uses)) {
        assert.match(uses, /^[\w-]+\/[\w-]+@[0-9a-f]{40}$/, `${uses} pinned by commit`);
        assert.doesNotMatch(uses, /login/, name);
        if (uses.startsWith('actions/checkout@')) {
          assert.deepEqual([given['persist-credentials'], given['fetch-depth']], [false, 0], name);
        }
      }
    }
  });
});

describe('no other way to a release', () => {
  test('docker-image.yml publishes only pushes to main, with a switch that older definitions do not know', () => {
    assert.deepEqual(image.on.push, { branches: ['main'] });
    assert.equal(image.on.workflow_dispatch, null, 'a start by hand has no input, and only builds');
    const { build, publish } = image.jobs;
    assert.equal(publish.if, `github.event_name == 'push' && ${IS_ON}`);
    assert.equal(build.with.kind, `\${{ github.event_name == 'push' && ${IS_ON} && 'main' || '' }}`);
    assert.deepEqual(runsOf(publish), ['node tools/release.mjs publish-main "$RUNNER_TEMP/image"']);
    for (const name of readdirSync(FOLDER)) {
      const text = readFileSync(path.join(FOLDER, name), 'utf8');
      assert.doesNotMatch(text, /IMAGE_PUBLISH_ENABLED/, name);
    }
  });

  test('a push to main of this repository fails loudly while nobody has decided about the switch', () => {
    const { if: when, steps } = image.jobs.switch;
    const isUndecided = "vars.ENGINE_IMAGES_ENABLED == ''";
    assert.equal(when, `github.event_name == 'push' && github.repository == 'foliwake/foliwake' && ${isUndecided}`);
    const run = spawnSync('bash', ['-e', '-c', steps[0].run], { encoding: 'utf8', timeout: 20_000 });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /^::error::Set the repository variable ENGINE_IMAGES_ENABLED/);
  });

  test('a run that is started again, or by hand, does not take the place of the newest push', () => {
    const { group, 'cancel-in-progress': cancels } = image.concurrency;
    const own = '${{ github.run_attempt > 1 && github.run_id || github.ref }}';
    assert.equal(group, `docker-image-\${{ github.event_name }}-${own}`);
    assert.equal(cancels, "${{ github.event_name == 'pull_request' }}");
  });

  test('jobs that move :main run one at a time, after any older definition of the workflow', () => {
    // The group that a push to main has in the older definitions.
    const older = 'docker-image-refs/heads/main';
    assert.deepEqual(image.jobs.publish.concurrency, { group: older, queue: 'max' });
    assert.notEqual(image.concurrency.group, older, 'a run would wait for itself');
    assert.equal(release.jobs.publish.concurrency, undefined, 'the group of the whole run holds for its jobs');
  });

  test('no other workflow may write packages, and none is started by a tag', () => {
    for (const name of readdirSync(FOLDER)) {
      const { on, jobs } = workflow(name);
      assert.equal(on.push?.tags, undefined, name);
      if (['release.yml', 'docker-image.yml'].includes(name)) continue;
      for (const job of Object.values(jobs)) assert.notEqual(job.permissions?.packages, 'write', name);
    }
  });

  test('the script writes only in a workflow of a push to main', () => {
    const right = { GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push' };
    const wrong = [
      {},
      { ...right, GITHUB_ACTIONS: '' },
      { ...right, GITHUB_REF: 'refs/heads/feature' },
      { ...right, GITHUB_REF: 'refs/tags/v9.8.7' },
      { ...right, GITHUB_EVENT_NAME: 'workflow_dispatch' },
    ];
    for (const env of wrong) {
      for (const command of ['send-image', 'publish-image', 'publish-release', 'publish-main']) {
        const args = [path.join(ROOT, 'tools/release.mjs'), command, 'folder'];
        const run = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 20_000 });
        assert.equal(run.status, 1);
        assert.match(run.stderr, /^::error::Only the workflow of a push to main publishes\.$/m);
      }
    }
  });
});

describe('tests.yml', () => {
  const { on, concurrency, jobs } = workflow('tests.yml');

  test('called by a release has a group of its own, so another run does not end it', () => {
    assert.ok('workflow_call' in on);
    assert.equal(concurrency.group, "tests-${{ github.event_name == 'push' && github.run_id || github.ref }}");
  });

  test('a pull request has its CHANGELOG.md checked against what is released', () => {
    const step = jobs.hygiene.steps.find(({ run }) => run === 'node tools/release.mjs review');
    assert.equal(step.if, "github.event_name == 'pull_request' && github.repository == 'foliwake/foliwake'");
  });
});
