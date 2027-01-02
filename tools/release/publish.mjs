// The steps after a person has approved. Each one looks first: not there → do it; there and right → go on; there and
// different → stop. So the failed job of a run is run again and goes on where it was, with the same image.
//
// `release` is what the first job of the run found (tools/release.mjs, check): number, date, commit, position, notes
// and `feed`, the text of releases.json.
import { compareNumbers, lineOf } from './changelog.mjs';
import { refuseUnless } from './decision.mjs';
import { tagMessage } from './github.mjs';
import { checkIdentity, releaseIdentity } from './identity.mjs';
import { imageOf } from './state.mjs';

/** The tag is the one that this very run makes, for this commit and this image. */
export function checkOwnTag(tag, { number, commit }, digest, run) {
  const isOwn = tag?.commit === commit && tag.message === tagMessage(number, digest, run);
  refuseUnless(isOwn, `The tag v${number} is not the one of this run (${run}) and of ${digest}.`);
}

/** A moving name must lead to a release, or nobody could tell what is newer. */
export async function readMovingName(registry, name) {
  const now = await registry.releaseAt(name);
  const isKnown = now === null || now.position > 0;
  refuseUnless(isKnown, `:${name} leads to ${now?.digest}, which is no release. Find out who moved it.`);
  return now;
}

/** The tag, then the exact name. From the tag on, the number belongs to this run. */
export async function publishImage({ github, registry, run, log }, release, digest, own) {
  const { number, commit } = release;
  if (own) {
    checkOwnTag(own.tag, release, digest, run);
  } else {
    checkIdentity(await registry.platforms(digest), digest, releaseIdentity(release));
    refuseUnless((await registry.digestOf(number)) === null, `The image :${number} exists without a tag v${number}.`);
    const isMade = await github.createTag(number, commit, tagMessage(number, digest, run));
    refuseUnless(isMade, `Somebody else made the tag v${number} meanwhile.`);
    log(`Tag v${number} at ${commit}`);
  }
  const named = await registry.digestOf(number);
  if (named === digest) return;
  refuseUnless(named === null, `:${number} leads to ${named}, not to ${digest}.`);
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
async function publishPage({ github, log }, release) {
  const { number, feed } = release;
  const draft = await draftOf(github, release);
  if ((await github.feedOf(draft)) !== feed) await github.setFeed(draft, feed);
  const filled = (await github.releases()).find(({ id }) => id === draft.id);
  const isRight = (await github.feedOf(filled)) === feed;
  refuseUnless(isRight, `The draft of v${number} does not have the right releases.json.`);
  await github.updateRelease(draft.id, { draft: false, make_latest: 'true' });
  log(`Release page v${number}`);
}

/** The published page has the right file, and GitHub gives servers the file of this release or of a newer one. */
async function checkPage(github, { number, feed }) {
  const isPage = ({ draft, tag_name: tag }) => !draft && tag === `v${number}`;
  const page = (await github.releases()).find(isPage);
  refuseUnless(page, `v${number} is not published.`);
  const isRight = (await github.feedOf(page)) === feed;
  refuseUnless(isRight, `releases.json of v${number} is not the one that this release makes.`);
  const latest = await github.latestTag();
  const isReached = latest !== null && compareNumbers(latest.slice(1), number) >= 0;
  refuseUnless(isReached, `GitHub's latest release is ${latest}, not v${number}.`);
}

/** Leads a moving name to this release. It only ever goes to a higher position. */
async function moveName({ registry, log }, name, { position }, digest) {
  const now = await readMovingName(registry, name);
  if (now?.digest === digest) return;
  if (now !== null && now.position >= position) {
    log(`:${name} leads to a newer release and stays`);
    return;
  }
  await registry.setName(name, digest);
  log(`:${name} is ${digest}`);
}

/**
 * Leads the name of every other line (`:1.2`) to the newest release of that line. It is there already, unless the run
 * of that release stopped after its page and could not go on: a line that has ended gets no further release. The image
 * is the one that the tag of that release names; its exact name must lead there too.
 */
async function finishOtherLines(world, { number }, used) {
  const done = new Set([lineOf(number)]);
  for (const { number: other, tag, position } of used.filter(({ page }) => page !== null)) {
    const line = lineOf(other);
    if (done.has(line)) continue;
    done.add(line);
    const digest = imageOf(tag);
    const isRight = digest !== null && (await world.registry.digestOf(other)) === digest;
    refuseUnless(isRight, `:${other} does not lead to the image that the tag v${other} names (${digest}).`);
    await moveName(world, line, { position }, digest);
  }
}

/** The page, then the moving names. `latest` comes after everything else of this release. */
export async function publishRelease(world, release, digest, { own, used }) {
  const { number } = release;
  checkOwnTag(own?.tag, release, digest, world.run);
  refuseUnless((await world.registry.digestOf(number)) === digest, `:${number} does not lead to ${digest}.`);
  if (own.page === null) await publishPage(world, release);
  await checkPage(world.github, release);
  await moveName(world, lineOf(number), release, digest);
  await moveName(world, 'latest', release, digest);
  await finishOtherLines(world, release, used);
}

/**
 * `:main` for the image of this commit, while it is still the newest one of main. The workflow lets one job at a time
 * do this, a job that is run again too: between the look and the write no other one moves the name.
 */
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
