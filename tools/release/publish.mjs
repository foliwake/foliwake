// The steps after a person has approved. Each one looks first: not there → do it; there and right → go on; there and
// different → stop. So a run that stopped anywhere is started again and goes on from there, with the same image.
import { lineOf } from './changelog.mjs';
import { checkName, refuseUnless } from './decision.mjs';
import { feedText } from './feed.mjs';

const PLATFORMS = 'linux/amd64, linux/arm64';

/** The image was built as this release, from this commit, for both platforms. */
async function checkCandidate(registry, { section: { number }, commit, position }, digest) {
  const platforms = await registry.platforms(digest);
  const found = Object.keys(platforms).sort().join(', ');
  refuseUnless(found === PLATFORMS, `The image ${digest} is for "${found}", not for ${PLATFORMS}.`);
  const place = `${position}`;
  const expected = { kind: 'release', commit, position: place, release: number, 'release-position': place };
  for (const [platform, labels] of Object.entries(platforms)) {
    for (const [name, value] of Object.entries(expected)) {
      const isRight = labels[name] === value;
      refuseUnless(isRight, `The image ${digest} (${platform}) has ${name} "${labels[name]}", not "${value}".`);
    }
  }
}

/** The tag, then the exact name. From the tag on, this release must be finished before any other. */
export async function publishImage({ github, registry, log }, release, digest) {
  const { section, commit } = release;
  const { number } = section;
  const isSame = release.digest === null || release.digest === digest;
  refuseUnless(isSame, `The tag v${number} names ${release.digest}, not ${digest}.`);
  await checkCandidate(registry, release, digest);
  if (release.digest === null) {
    const isMade = await github.createTag(number, commit, digest);
    refuseUnless(isMade, `Another run made the tag v${number} meanwhile. Start this run again.`);
    log(`Tag v${number} at ${commit}`);
  }
  if ((await registry.digestOf(number)) === digest) return;
  await registry.setName(number, digest);
  log(`:${number} is ${digest}`);
}

/** The draft of this release with its notes, made when there is none. */
async function draftOf(github, { number, notes }) {
  const isDraft = ({ draft, tag_name: tag }) => draft && tag === `v${number}`;
  const drafts = (await github.releases()).filter(isDraft);
  refuseUnless(drafts.length < 2, `There are ${drafts.length} drafts of v${number}. Delete all but one.`);
  const draft = drafts[0] ?? (await github.createDraft(number, notes));
  return draft.body === notes ? draft : github.updateRelease(draft.id, { body: notes });
}

/** The page with its notes and releases.json, complete before anybody sees it. */
async function publishPage({ github, log }, section, text) {
  const { number } = section;
  const draft = await draftOf(github, section);
  if ((await github.feedOf(draft)) !== text) await github.setFeed(draft, text);
  const filled = (await github.releases()).find(({ id }) => id === draft.id);
  const isRight = (await github.feedOf(filled)) === text;
  refuseUnless(isRight, `The draft of v${number} does not have the right releases.json.`);
  await github.updateRelease(draft.id, { draft: false, make_latest: 'true' });
  log(`Release page v${number}`);
}

/** The published page has the right file, and GitHub gives it to servers as the newest one. */
async function checkPage(github, number, text) {
  const isPage = ({ draft, tag_name: tag }) => !draft && tag === `v${number}`;
  const page = (await github.releases()).find(isPage);
  refuseUnless(page, `v${number} is not published.`);
  const isRight = (await github.feedOf(page)) === text;
  refuseUnless(isRight, `releases.json of v${number} is not the one that this release makes.`);
  const latest = await github.latestTag();
  refuseUnless(latest === `v${number}`, `GitHub's latest release is ${latest}, not v${number}.`);
}

/** Leads a moving name to this release. It only ever goes to a higher position. */
async function moveName({ registry, log }, name, { position, digest }, now) {
  if (now?.digest === digest) return;
  checkName(name, now);
  if (now !== null && now.position > position) {
    log(`:${name} leads to a newer release and stays`);
    return;
  }
  await registry.setName(name, digest);
  log(`:${name} is ${digest}`);
}

/** The page, then the moving names; `latest` last, so whoever follows it finds everything else in place. */
export async function publishRelease(world, release, { known, names }) {
  const { section, digest } = release;
  const { number } = section;
  refuseUnless(digest !== null, `There is no tag v${number} yet.`);
  const now = known.find((each) => each.number === number);
  refuseUnless(now.image === digest, `The image :${number} is not published yet.`);
  const text = feedText(release.releases);
  if (now.page === null) await publishPage(world, section, text);
  await checkPage(world.github, number, text);
  const line = lineOf(number);
  await moveName(world, line, release, names[line] ?? null);
  await moveName(world, 'latest', release, names.latest);
}

/** `:main` for the image of this commit, while it is still the newest one of main. */
export async function moveMain({ github, registry, log }, commit, digest) {
  const tip = await github.tipOf('main');
  if (tip !== commit) {
    log(`main is at ${tip}: :main is for the run of that commit`);
    return;
  }
  if ((await registry.digestOf('main')) === digest) return;
  await registry.setName('main', digest);
  log(`:main is ${digest}`);
}
