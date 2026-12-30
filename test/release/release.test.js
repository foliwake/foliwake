// The release script against a GitHub and a registry of the test (world.js): what may be released, and that a run
// which stops anywhere can be started again until everything is in place, with the same image from the tag on.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { parseFeed } from '../../dist/engine-updates/feed.js';
import { mainStep, published } from '../../tools/release.mjs';
import { parseChangelog } from '../../tools/release/changelog.mjs';
import { tagMessage } from '../../tools/release/github.mjs';
import { publishRelease } from '../../tools/release/publish.mjs';
import { Run, Services, commitOf } from './world.js';

const section = (number, text = 'A fix.', heading = 'Fixed') =>
  `## ${number} (2027-01-12)\n\n### ${heading}\n\n- ${text}\n`;
const FIRST = section('9.8.0');
const SECOND = section('9.8.1', 'Another fix.', 'Security');
const THIRD = section('9.9.0', 'New.', 'New');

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
  await run.all();
  return run;
}

const nameOf = (name) => services.names.get(name);
const pageOf = (number) => services.releases.find(({ tag_name: tag, draft }) => tag === `v${number}` && !draft);
const feedOf = (number) => parseFeed(pageOf(number).assets[0].text);
const digestIn = (number) => /@(sha256:\w+)/.exec(services.objects.get(services.tags.get(number)).message)[1];

/** Everything of this release is in place, once. */
function assertReleased(number, { names = [number, number.replace(/\.\d+$/, ''), 'latest'] } = {}) {
  const digest = digestIn(number);
  for (const name of names) assert.equal(nameOf(name), digest, name);
  assert.ok(services.attested.has(digest));
  assert.equal(services.releases.filter(({ tag_name: tag }) => tag === `v${number}`).length, 1, 'one page');
  assert.equal(pageOf(number).assets.length, 1);
  assert.equal(feedOf(number).releases[0].number, number);
}

beforeEach(async () => {
  services = new Services();
  await services.start();
});
afterEach(() => services.stop());

describe('what a run may do', () => {
  test('without a section with a number: nothing, and nothing is written', async () => {
    const run = merge('## Unreleased\n\n- Later.\n');
    assert.equal(await run.check(), null);
    assert.match(run.lines[0], /^Nothing to release: /);
    assert.deepEqual([run.outputs, run.summary, services.writes], [{}, '', []]);
  });

  test('a first release, then a patch, then the next line', async () => {
    const first = await release(FIRST);
    assert.match(
      first.summary,
      /^# Engine 9\.8\.0 \(2027-01-12\)\n\nCommit 0+4, position 4\. A new image will be built\./,
    );
    assert.match(first.summary, /### Fixed\n\n- A fix\./);
    assertReleased('9.8.0');
    assert.equal(services.objects.get(services.tags.get('9.8.0')).object.sha, commitOf(4));

    await release(`${SECOND}\n${FIRST}`);
    assertReleased('9.8.1');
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
    const list = await published(first.world(false));
    assert.deepEqual(
      list.map(({ number }) => number),
      ['9.9.0', '9.8.1', '9.8.0'],
    );
  });

  test('without a reviewer: refused before anything is built, with what to do', async () => {
    const run = merge(FIRST);
    for (const reviewers of [null, []]) {
      services.reviewers = reviewers;
      await assert.rejects(run.all(), /"engine-release" has no required reviewer\. Set it up first: RELEASING\.md/);
    }
    assert.deepEqual([run.builds, services.writes], [0, []]);
  });

  test('a reviewer who was taken away while the run waited stops it too', async () => {
    const run = merge(FIRST);
    await run.check();
    run.build();
    services.reviewers = [];
    await assert.rejects(run.publish(), /has no required reviewer/);
    assert.deepEqual(services.writes, []);
  });

  const refuses = async (run, message) => {
    const before = services.writes.length;
    await assert.rejects(run.all(), message);
    assert.deepEqual([run.builds, services.writes.length], [0, before], 'nothing is built or written');
  };

  test('a commit that is not on main', async () => {
    merge(FIRST);
    await refuses(new Run(services, 'f'.repeat(40), services.main.changelog), /f{40} is not a commit of main/);
  });

  test('a number that is not higher, or a commit that is not newer, than what is there', async () => {
    const early = merge('## Unreleased\n');
    await release(`${SECOND}`);
    await refuses(merge(FIRST), /9\.8\.0 is not higher than 9\.8\.1/);
    services.main.changelog = `# Changelog\n\n${THIRD}\n${SECOND}`;
    await refuses(new Run(services, early.commit, services.main.changelog), /is not newer than the one of 9\.8\.1/);
  });

  test('an older section that was never released, and a release without its section', async () => {
    await refuses(merge(`${SECOND}\n${FIRST}`), /9\.8\.0 was never released/);
    await release(FIRST);
    await refuses(merge(SECOND), /no section for 9\.8\.0, which is released/);
  });

  test('a tag or an image name that no release made keeps its number', async () => {
    services.tags.set('9.8.0', commitOf(1));
    await refuses(merge(FIRST), /The tag v9\.8\.0 was not made by a release/);
    await refuses(merge(SECOND), /9\.8\.0 .*is not finished/);
    services.tags.clear();
    services.names.set('9.8.0', services.build({ kind: 'main' }));
    await refuses(merge(FIRST), /The image :9\.8\.0 exists without a tag/);
  });

  test('a section that main corrected or withdrew: the old run releases nothing, the new one what main asks', async () => {
    const old = merge(FIRST);
    const corrected = merge(section('9.8.0', 'A better text.'));
    await refuses(old, /main does not ask for this 9\.8\.0 any more/);
    await corrected.all();
    assert.match(pageOf('9.8.0').body, /A better text/);

    const withdrawn = merge(`${THIRD}\n${services.main.changelog}`);
    await withdrawn.check();
    withdrawn.build();
    merge(services.main.changelog.replace(THIRD, '').replaceAll('# Changelog\n\n', ''));
    const before = services.writes.length;
    await assert.rejects(withdrawn.publish(), /does not ask for this 9\.9\.0 any more/, 'also after it waited');
    assert.equal(services.writes.length, before);
  });
});

describe('a run that is started again', () => {
  test('after everything is done: nothing, for this release and for an older one', async () => {
    const first = await release(FIRST);
    const second = await release(`${SECOND}\n${FIRST}`);
    const [before, names] = [services.writes.length, new Map(services.names)];
    for (const run of [first, second]) {
      await run.all();
      assert.match(run.lines.at(-1), /^Nothing to release: 9\.8\.\d is released already/);
      await run.publish(); // only the last job again
    }
    assert.deepEqual([services.writes.length, services.names], [before, names]);
  });

  /** How many writes a release makes, from a run without a fault. */
  async function countWrites(setUp) {
    await setUp();
    const before = services.writes.length;
    await merge(`${SECOND}\n${FIRST}`).all();
    return services.writes.length - before;
  }

  test('after any write failed, before it took effect or after: it ends in place, and from the tag on with one image', async () => {
    const setUp = () => release(FIRST);
    const writes = await countWrites(setUp);
    assert.equal(writes, 8, 'tag object, tag, name, draft, file, page, line, latest');
    for (let at = 1; at <= writes; at++) {
      for (const mode of ['before', 'after']) {
        await services.stop();
        services = new Services();
        await services.start();
        await setUp();
        const run = merge(`${SECOND}\n${FIRST}`);
        services.failAt(at, mode);
        await assert.rejects(run.all(), undefined, `write ${at}, ${mode}`);
        services.failAt(null);
        const isTagged = services.tags.has('9.8.1');
        const digest = isTagged ? digestIn('9.8.1') : null;
        const builds = run.builds;
        await run.all();
        assertReleased('9.8.1');
        assert.equal(run.builds, isTagged ? builds : builds + 1, `write ${at}, ${mode}: builds`);
        if (isTagged) assert.equal(digestIn('9.8.1'), digest);
        await run.all();
        assert.match(run.lines.at(-1), /released already/);
      }
    }
  });

  test('only the last job again: it goes on with the image that was approved', async () => {
    const run = merge(FIRST);
    services.failAt(1, 'before');
    await assert.rejects(run.all());
    services.failAt(null);
    await run.publish();
    assertReleased('9.8.0');
    assert.equal(run.builds, 1);
  });

  test('a stopped release holds up the next one, and a newer run can finish it', async () => {
    const stopped = merge(FIRST);
    services.failAt(4, 'before');
    await assert.rejects(stopped.all());
    services.failAt(null);
    const next = merge(`${SECOND}\n${FIRST}`);
    await assert.rejects(next.all(), /9\.8\.0 \(commit 0+4\) is not finished: start its run again/);
    const newer = merge(FIRST);
    await newer.all();
    assert.equal(newer.builds, 0);
    assertReleased('9.8.0');
    assert.equal(feedOf('9.8.0').releases[0].commit, commitOf(4), 'the commit is the one of the tag');
    services.main.changelog = next.changelog;
    await next.all();
    assertReleased('9.8.1');
  });
});

describe('an image, a tag or a name that is not what it should be', () => {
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
    await run.check();
    const wrong = [
      [services.build(labels({ commit: commitOf(3) })), /has commit "0+3", not "0+4"/],
      [services.build(labels({ position: 5 })), /has position "5", not "4"/],
      [services.build(labels({ release: '9.8.1' })), /has release "9\.8\.1"/],
      [services.build({ kind: 'development' }), /has kind "development"/],
      [services.build(labels(), ['amd64']), /is for "linux\/amd64", not for/],
      [`sha256:${'0'.repeat(64)}`, /is not in the registry/],
    ];
    for (const [digest, message] of wrong) {
      run.digest = digest;
      await assert.rejects(run.publish(), message);
    }
    assert.deepEqual(services.writes, []);
  });

  test('another digest than the one of the tag stops the run', async () => {
    const run = merge(FIRST);
    services.failAt(3, 'before');
    await assert.rejects(run.all());
    services.failAt(null);
    run.build();
    await assert.rejects(run.publish(), /The tag v9\.8\.0 names sha256:\w+, not sha256:/);
    services.names.set('9.8.0', run.digest);
    await assert.rejects(run.all(), /:9\.8\.0 leads to sha256:\w+, but its tag names/);
  });

  test('two releases of one number at once: the one that makes the tag goes on, the other stops', async () => {
    const one = merge(FIRST);
    await one.check();
    one.build();
    const theirs = services.build(labels());
    services.meanwhile = () => {
      services.objects.set('theirs', {
        message: tagMessage('9.8.0', theirs),
        object: { type: 'commit', sha: commitOf(4) },
      });
      services.tags.set('9.8.0', 'theirs');
    };
    await assert.rejects(one.publish(), /Another run made the tag v9\.8\.0 meanwhile/);
    assert.equal(nameOf('9.8.0'), undefined);
    await one.all();
    assertReleased('9.8.0');
    assert.equal(digestIn('9.8.0'), theirs);
  });

  test('two releases of different numbers at once: the later one waits for the first', async () => {
    const [one, two] = [merge(FIRST), merge(`${SECOND}\n${FIRST}`)];
    const results = await Promise.allSettled([one.all(), two.all()]);
    assert.ok(results.some(({ status }) => status === 'rejected'));
    services.main.changelog = one.changelog;
    await one.all();
    services.main.changelog = two.changelog;
    await two.all();
    assertReleased('9.8.1');
    assertReleased('9.8.0', { names: ['9.8.0'] });
  });

  test('a moving name that is ahead stays; one that no release made stops the run', async () => {
    await release(FIRST);
    const run = merge(`${SECOND}\n${FIRST}`);
    services.failAt(7, 'before');
    await assert.rejects(run.all());
    services.failAt(null);
    const strange = services.build({ kind: 'main' });
    services.names.set('latest', strange);
    await assert.rejects(run.all(), /:latest leads to sha256:\w+, which no release made/);
    assert.equal(nameOf('latest'), strange);
    services.names.set('latest', digestIn('9.8.0'));
    await run.all();
    assertReleased('9.8.1');
  });

  test('a moving name that went ahead meanwhile is not moved back', async () => {
    const first = await release(FIRST);
    const newer = await release(`${SECOND}\n${FIRST}`);
    const place = { digest: digestIn('9.8.1'), position: 8 };
    const image = digestIn('9.8.0');
    services.releases.find(({ tag_name: tag }) => tag === 'v9.8.0').isLatest = true;
    pageOf('9.8.1').isLatest = false;
    const [section] = parseChangelog(first.changelog);
    const it = { ...section, commit: commitOf(4), position: 4 };
    const state = { known: [{ number: '9.8.0', image, page: pageOf('9.8.0') }], names: { latest: place, 9.8: place } };
    await publishRelease(newer.world(), { section, digest: image, position: 4, releases: [it] }, state);
    assert.deepEqual([nameOf('latest'), nameOf('9.8')], [place.digest, place.digest]);
    assert.match(newer.lines.at(-1), /:latest leads to a newer release and stays/);
  });

  test('a published list that is another one, or a page that is not the latest, stops the run', async () => {
    const run = merge(FIRST);
    services.failAt(7, 'before');
    await assert.rejects(run.all());
    services.failAt(null);
    const page = pageOf('9.8.0');
    const [asset] = page.assets;
    page.assets = [{ ...asset, text: '{}' }];
    await assert.rejects(run.all(), /releases\.json of v9\.8\.0 is not the one/);
    page.assets = [asset];
    page.isLatest = false;
    await assert.rejects(run.all(), /latest release is null, not v9\.8\.0/);
    page.isLatest = true;
    await run.all();
    assertReleased('9.8.0');
  });

  test('a draft with other notes or another file is put right; two drafts stop the run', async () => {
    const run = merge(FIRST);
    services.failAt(6, 'before');
    await assert.rejects(run.all());
    services.failAt(null);
    const [draft] = services.releases;
    draft.body = 'old';
    draft.assets[0].text = 'old';
    services.releases.push({ ...draft, id: 'second', assets: [] });
    await assert.rejects(run.all(), /There are 2 drafts of v9\.8\.0/);
    services.releases.pop();
    await run.all();
    assertReleased('9.8.0');
    assert.match(pageOf('9.8.0').body, /A fix/);
  });
});

describe(':main', () => {
  test('goes to the image of the newest commit; an old run that is started again leaves it', async () => {
    const old = merge('## Unreleased\n');
    const image = services.build({ kind: 'main' });
    await mainStep(old.world(), image);
    assert.equal(nameOf('main'), image);
    const newer = merge('## Unreleased\n');
    const next = services.build({ kind: 'main' });
    await mainStep(old.world(), services.build({ kind: 'main' }));
    assert.equal(nameOf('main'), image, 'main is ahead of that run');
    await mainStep(newer.world(), next);
    await mainStep(old.world(), image);
    assert.equal(nameOf('main'), next);
  });
});
