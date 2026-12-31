// The release script against a GitHub and a registry of the test (world.js): what may be released, and that a run which
// stops anywhere goes on with its failed jobs until everything is in place, always with the image that was approved.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { parseFeed } from '../../dist/engine-updates/feed.js';
import { published } from '../../tools/release.mjs';
import { tagMessage } from '../../tools/release/github.mjs';
import { readImageFolder } from '../../tools/release/image-folder.mjs';
import { Run, Services, commitOf } from './world.js';

const section = (number, text = 'A fix.', heading = 'Fixed') =>
  `## ${number} (2027-01-12)\n\n### ${heading}\n\n- ${text}\n`;
const FIRST = section('9.8.0');
const SECOND = section('9.8.1', 'Another fix.', 'Security');
const THIRD = section('9.9.0', 'New.', 'New');
const givenUp = (number) => `## ${number} (not released)\n\nIts run could not go on.\n`;

let services;

/** Merges a change of CHANGELOG.md into main, after some commits without one; the run that it starts. */
function merge(changelog, before = 3) {
  const { main } = services;
  const from = main.commits.length;
  for (let index = 1; index <= before + 1; index++) main.commits.push(commitOf(from + index));
  main.changelog = `# Changelog\n\n${changelog}`;
  return new Run(services, main.commits.at(-1), main.changelog);
}

async function release(changelog) {
  const run = merge(changelog);
  await run.goOn();
  return run;
}

/** Everything until a person approves. */
async function untilApproval(run) {
  for (const job of ['check', 'build', 'candidate']) await run.job(job);
}

/** Runs until the write `at` of the publishing job, which fails. */
async function stopAt(run, at, mode = 'before') {
  await untilApproval(run);
  services.failAt(at, mode);
  await assert.rejects(run.goOn(), undefined, `write ${at}, ${mode}`);
  services.failAt(null);
}

const nameOf = (name) => services.names.get(name);
const pageOf = (number) => services.releases.find(({ tag_name: tag, draft }) => tag === `v${number}` && !draft);
const feedOf = (number) => parseFeed(pageOf(number).assets[0].text);
const tagOf = (number) => services.objects.get(services.tags.get(number));
const digestIn = (number) => /@(sha256:\w+)/.exec(tagOf(number).message)[1];

/** Everything of this release is in place, once. */
function assertReleased(number, { names = [number, number.replace(/\.\d+$/, ''), 'latest'] } = {}) {
  const digest = digestIn(number);
  for (const name of names) assert.equal(nameOf(name), digest, name);
  assert.ok(services.attested.has(digest));
  assert.equal(services.releases.filter(({ tag_name: tag }) => tag === `v${number}`).length, 1, 'one page');
  assert.equal(pageOf(number).assets.length, 1);
  assert.equal(feedOf(number).releases[0].number, number);
}

/** What is out there, to see that nothing of it changed. A run that is started again may attest its image again. */
const snapshot = () => {
  const { tags, names, releases } = services;
  const writes = services.writes.filter((write) => !write.endsWith('/attestations'));
  return structuredClone({ tags, names, releases, writes });
};

beforeEach(async () => {
  services = new Services();
  await services.start();
});
afterEach(() => services.stop());

describe('what a run may do', () => {
  test('without a section with a number: nothing, and nothing is written', async () => {
    for (const changelog of ['## Unreleased\n\n- Later.\n', givenUp('9.8.0')]) {
      const run = merge(changelog);
      await run.goOn();
      assert.match(run.lines[0], /^Nothing to release: /);
      assert.deepEqual([run.handedOn, run.summary, services.writes], [{ check: {} }, '', []]);
    }
  });

  test('a first release, then a patch, then the next line', async () => {
    const first = await release(FIRST);
    assert.match(
      first.summary,
      /^# Engine 9\.8\.0 \(2027-01-12\)\n\nCommit 0+4, position 4\.\n\n### Fixed\n\n- A fix\./,
    );
    assertReleased('9.8.0');
    assert.equal(first.handedOn.check.older, commitOf(1), 'the engine to go back to');
    assert.equal(tagOf('9.8.0').object.sha, commitOf(4));
    assert.equal(digestIn('9.8.0'), readImageFolder(first.handedOn.build.folder).digest);

    const second = await release(`${SECOND}\n${FIRST}`);
    assertReleased('9.8.1');
    assert.equal(second.handedOn.check.older, commitOf(4));
    await release(`${THIRD}\n${SECOND}\n${FIRST}`);
    assertReleased('9.9.0');
    assert.equal(nameOf('9.8'), digestIn('9.8.1'), 'the older line stays at its newest patch');
    assertReleased('9.8.0', { names: ['9.8.0'] });

    const { releases, latestSecurity, complete } = feedOf('9.9.0');
    const places = releases.map(({ number, position, commit }) => [number, position, commit]);
    assert.deepEqual(places, [
      ['9.9.0', 12, commitOf(12)],
      ['9.8.1', 8, commitOf(8)],
      ['9.8.0', 4, commitOf(4)],
    ]);
    assert.deepEqual([latestSecurity.number, complete], ['9.8.1', true]);
    const list = await published(first.world({ mayWrite: false }));
    assert.deepEqual(list[0], { number: '9.9.0', commit: commitOf(12) });
    assert.equal(list.length, 3);
  });

  test('without a reviewer: refused before anything is built, and again after the wait', async () => {
    const run = merge(FIRST);
    for (const reviewers of [null, []]) {
      services.reviewers = reviewers;
      await assert.rejects(run.goOn(), /"engine-release" has no required reviewer\. Set it up first: RELEASING\.md/);
    }
    assert.deepEqual([run.builds, services.writes], [0, []]);
    services.reviewers = [{ type: 'User' }];
    await untilApproval(run);
    services.reviewers = [];
    await assert.rejects(run.goOn(), /has no required reviewer/);
    assert.equal(services.tags.size, 0);
  });

  const refuses = async (run, message) => {
    const before = services.writes.length;
    await assert.rejects(run.goOn(), message);
    assert.deepEqual([run.builds, services.writes.length], [0, before], 'nothing is built or written');
  };

  test('a commit that is not on main', async () => {
    merge(FIRST);
    await refuses(new Run(services, 'f'.repeat(40), services.main.changelog), /f{40} is not a commit of main/);
  });

  test('a commit that is not newer than the one of a release', async () => {
    const early = merge('## Unreleased\n');
    await release(SECOND);
    services.main.changelog = `# Changelog\n\n${THIRD}\n${SECOND}`;
    await refuses(new Run(services, early.commit, services.main.changelog), /is not newer than the one of 9\.8\.1/);
  });

  test('an older section that is not released, and a used number without its section', async () => {
    await refuses(merge(`${SECOND}\n${FIRST}`), /9\.8\.0 is not released yet, and there is one release at a time/);
    await release(SECOND);
    await refuses(merge(FIRST), /no section for 9\.8\.1, which is used already/);
    await refuses(merge(`${THIRD}\n${givenUp('9.8.1')}`), /says that 9\.8\.1 is not released, but it has its page/);
  });

  test('a tag or an image name that no run made', async () => {
    services.tags.set('9.8.0', commitOf(1));
    await refuses(merge(FIRST), /The tag v9\.8\.0 exists already\. No run made it\. .*use the next number/);
    services.tags.clear();
    services.names.set('9.8.0', services.hold({ kind: 'main' }));
    await refuses(merge(FIRST), /The image :9\.8\.0 exists without a tag/);
    services.names.clear();
    services.names.set('latest', services.hold({ kind: 'main' }));
    await refuses(merge(FIRST), /:latest leads to sha256:\w+, which is no release/);
  });

  test('a section that main corrected or withdrew: the old run releases nothing, the new one does', async () => {
    const old = merge(FIRST);
    const waiting = merge(FIRST);
    await untilApproval(waiting);
    const corrected = merge(section('9.8.0', 'A better text.'));
    await refuses(old, /main does not ask for this 9\.8\.0 any more/);
    await assert.rejects(waiting.goOn(), /main does not ask for this 9\.8\.0 any more/, 'also after it waited');
    assert.equal(services.tags.size, 0);
    await corrected.goOn();
    assert.match(pageOf('9.8.0').body, /A better text/);
  });
});

describe('a run that stopped', () => {
  const both = `${SECOND}\n${FIRST}`;

  /** What a whole release writes, from a run without a fault. */
  async function writesOfARelease() {
    await release(FIRST);
    const run = merge(both);
    await untilApproval(run);
    const before = services.writes.length;
    await run.goOn();
    return services.writes.slice(before).map((write) => write.replace(/[^ ]*\/foliwake\/foliwake/, ''));
  }

  test('at any write, before or after it took effect, goes on with its failed job and the approved image', async () => {
    const writes = await writesOfARelease();
    const steps = [
      /^POST \/git\/tags$/,
      /^POST \/git\/refs$/,
      /^PUT \/manifests\/9\.8\.1$/,
      /^POST \/attestations$/,
      /^POST \/releases$/,
      /^POST \/releases\/.*\/upload$/,
      /^PATCH \/releases\/[^/]+$/,
      /^PUT \/manifests\/9\.8$/,
      /^PUT \/manifests\/latest$/,
    ];
    assert.equal(writes.length, steps.length, writes.join('\n'));
    steps.forEach((step, index) => assert.match(writes[index], step));
    for (let at = 1; at <= steps.length; at++) {
      for (const mode of ['before', 'after']) {
        await services.stop();
        services = new Services();
        await services.start();
        await release(FIRST);
        const run = merge(both);
        await stopAt(run, at, mode);
        const { digest } = run.approved();
        await run.goOn();
        assertReleased('9.8.1');
        assert.deepEqual([digestIn('9.8.1'), run.builds], [digest, 1], `write ${at}, ${mode}`);
      }
    }
  });

  test('while the image is sent: the job is run again, and what is there is not sent again', async () => {
    const run = merge(FIRST);
    await run.job('check');
    await run.job('build');
    for (const [at, mode] of [
      [3, 'before'],
      [1, 'after'],
      [4, 'after'],
    ]) {
      services.failAt(at, mode);
      await assert.rejects(run.job('candidate'));
      services.failAt(null);
    }
    await run.goOn();
    assertReleased('9.8.0');
    const sent = services.writes.filter((write) => /^PUT .*\/blobs\//.test(write));
    assert.equal(new Set(sent).size, sent.length);
    assert.equal(sent.length, services.blobs.size, 'each file once');
  });

  test('before its tag "Re-run all jobs" begins anew; after it that is refused, and so is any other run', async () => {
    const run = merge(FIRST);
    await stopAt(run, 1);
    await run.all();
    assertReleased('9.8.0');
    assert.equal(run.builds, 2);

    const second = merge(both);
    await stopAt(second, 3);
    const other = merge(both);
    const before = snapshot();
    const message =
      /The tag v9\.8\.1 exists already\. Only its own run can go on, with "Re-run failed jobs": https:\S+\./;
    await assert.rejects(other.goOn(), message);
    await assert.rejects(other.goOn(), new RegExp(`${second.address}\\. If it cannot, use the next number`));
    const kept = { ...second.handedOn };
    await assert.rejects(second.all(), message);
    assert.deepEqual(snapshot(), before);
    second.handedOn = kept;
    await second.goOn();
    assertReleased('9.8.1');
  });

  test('that is finished and run again changes nothing, also when a newer release is out', async () => {
    const first = await release(FIRST);
    const second = await release(both);
    const before = snapshot();
    for (const run of [first, second]) {
      await run.job('publish');
      await run.all();
      assert.match(run.lines.at(-1), /^Nothing to release: 9\.8\.\d is released already/);
    }
    assert.deepEqual(snapshot(), before);
  });

  test('after its page: the next release of another line moves the names that are missing', async () => {
    await release(FIRST);
    const stopped = merge(both);
    await stopAt(stopped, 8);
    assert.equal(nameOf('9.8'), digestIn('9.8.0'));
    const next = merge(`${THIRD}\n${both}`);
    await stopAt(next, 10);
    assert.equal(nameOf('9.8'), digestIn('9.8.0'), 'the last write is the one of the other line');
    await next.goOn();
    assertReleased('9.9.0');
    assertReleased('9.8.1', { names: ['9.8.1', '9.8'] });
    const before = snapshot();
    await stopped.goOn();
    assert.deepEqual(snapshot(), before);
    assert.match(stopped.lines.at(-1), /:latest leads to a newer release and stays/);
  });

  test('after its page: an exact name that leads to another image does not get the line', async () => {
    const stopped = merge(FIRST);
    await stopAt(stopped, 8);
    // Another build of the very same commit: every label is the same, only the digest is not.
    const same = { kind: 'release', commit: commitOf(4), position: 4, release: '9.8.0', 'release-position': 4 };
    services.names.set('9.8.0', services.hold(same));
    const next = merge(`${THIRD}\n${FIRST}`);
    await assert.rejects(next.goOn(), /:9\.8\.0 does not lead to the image that the tag v9\.8\.0 names/);
    assert.equal(nameOf('9.8'), undefined);
    services.names.set('9.8.0', digestIn('9.8.0'));
    await next.goOn();
    assert.equal(nameOf('9.8'), digestIn('9.8.0'));
  });

  test('for good: the number is given up, the next one is released, and nothing of the old one moves', async () => {
    const lost = merge(FIRST);
    await stopAt(lost, 5);
    const [tag, image] = [services.tags.get('9.8.0'), nameOf('9.8.0')];
    const next = merge(`${SECOND}\n${givenUp('9.8.0')}`);
    await assert.rejects(lost.goOn(), /main does not ask for this 9\.8\.0 any more/);
    await next.goOn();
    assertReleased('9.8.1');
    const before = snapshot();
    await assert.rejects(lost.goOn(), /9\.8\.1 is used already, so 9\.8\.0 is not published any more/);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual([services.tags.get('9.8.0'), nameOf('9.8.0')], [tag, image]);
    assert.equal(pageOf('9.8.0'), undefined);
    assert.deepEqual(
      feedOf('9.8.1').releases.map(({ number }) => number),
      ['9.8.1'],
    );
    const list = await published(next.world());
    assert.deepEqual(
      list.map(({ number }) => number),
      ['9.8.1'],
    );
  });
});

describe('an image, a tag, a name or a page that is not what it should be', () => {
  const labels = (more = {}) => ({
    kind: 'release',
    commit: commitOf(4),
    position: 4,
    release: '9.8.0',
    'release-position': 4,
    ...more,
  });

  test('a candidate that is not this release, or not for both platforms, gets no tag', async () => {
    const run = merge(FIRST);
    await untilApproval(run);
    const wrong = [
      [services.hold(labels({ commit: commitOf(3) })), /has commit "0+3", not "0+4"/],
      [services.hold(labels({ position: 5 })), /has position "5", not "4"/],
      [services.hold(labels({ release: '9.8.1' })), /has release "9\.8\.1"/],
      [services.hold({ kind: 'development' }), /has kind "development"/],
      [services.hold(labels(), ['amd64']), /is for "linux\/amd64", not for/],
      [`sha256:${'0'.repeat(64)}`, /is not in the registry/],
    ];
    for (const [digest, message] of wrong) {
      run.handedOn.build = { digest };
      await assert.rejects(run.goOn(), message);
    }
    assert.equal(services.tags.size, 0);
  });

  test('another commit or another digest than the approved one stops the run', async () => {
    const run = merge(FIRST);
    await stopAt(run, 3);
    const approved = run.handedOn.build;
    run.handedOn.build = { digest: services.hold(labels()) };
    await assert.rejects(run.goOn(), /The tag v9\.8\.0 is not the one of this run/);
    run.handedOn.build = approved;
    run.commit = commitOf(3);
    await assert.rejects(run.goOn(), /This job has 0+3, but 0+4 was approved/);
    run.commit = commitOf(4);
    services.names.set('9.8.0', services.hold(labels()));
    await assert.rejects(run.goOn(), /:9\.8\.0 leads to sha256:\w+, not to sha256:/);
  });

  test('a tag that somebody else makes, even with the same commit and image, stops the run', async () => {
    const run = merge(FIRST);
    await untilApproval(run);
    const { digest } = run.approved();
    services.meanwhile = () => {
      const message = tagMessage('9.8.0', digest, 'https://github.com/foliwake/foliwake/actions/runs/0');
      services.objects.set('theirs', { message, object: { type: 'commit', sha: commitOf(4) } });
      services.tags.set('9.8.0', 'theirs');
    };
    await assert.rejects(run.goOn(), /Somebody else made the tag v9\.8\.0 meanwhile/);
    await assert.rejects(run.goOn(), /The tag v9\.8\.0 is not the one of this run/);
    assert.equal(nameOf('9.8.0'), undefined);
  });

  test('a moving name that is ahead stays; one that leads to no release stops the run', async () => {
    await release(FIRST);
    const run = merge(`${SECOND}\n${FIRST}`);
    await stopAt(run, 8);
    const strange = services.hold({ kind: 'main', position: 99 });
    services.names.set('9.8', strange);
    await assert.rejects(run.goOn(), /:9\.8 leads to sha256:\w+, which is no release/);
    assert.equal(nameOf('9.8'), strange);
    const ahead = services.hold(labels({ position: 99, release: '9.8.9' }));
    services.names.set('9.8', ahead);
    await run.goOn();
    assertReleased('9.8.1', { names: ['9.8.1', 'latest'] });
    assert.equal(nameOf('9.8'), ahead);
  });

  test('a published list that is another one, or a page that is not the latest, stops the run', async () => {
    const run = merge(FIRST);
    await stopAt(run, 8);
    const page = pageOf('9.8.0');
    const [asset] = page.assets;
    page.assets = [{ ...asset, text: '{}' }];
    await assert.rejects(run.goOn(), /releases\.json of v9\.8\.0 is not the one/);
    page.assets = [asset];
    page.isLatest = false;
    await assert.rejects(run.goOn(), /latest release is null, not v9\.8\.0/);
    page.isLatest = true;
    await run.goOn();
    assertReleased('9.8.0');
  });

  test('a draft with other notes or a broken file is put right; two drafts stop the run', async () => {
    const run = merge(FIRST);
    await stopAt(run, 7);
    const [draft] = services.releases;
    draft.body = 'old';
    draft.assets[0].state = 'starter'; // GitHub leaves this when an upload breaks off
    services.releases.push({ ...draft, id: 'second', assets: [] });
    await assert.rejects(run.goOn(), /There are 2 drafts of v9\.8\.0/);
    services.releases.pop();
    await run.goOn();
    assertReleased('9.8.0');
    assert.equal(pageOf('9.8.0').assets[0].state, 'uploaded');
    assert.match(pageOf('9.8.0').body, /A fix/);
  });
});
