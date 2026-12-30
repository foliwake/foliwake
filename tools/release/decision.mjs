// What a run may do, from CHANGELOG.md and from what is published, never from the order of the runs.
import { compareNumbers } from './changelog.mjs';
import { isComplete, positionOf } from './state.mjs';

/** Why a run must not release. Its text tells the maintainer what to do. */
export class Refusal extends Error {}

export function refuseUnless(isRight, message) {
  if (!isRight) throw new Refusal(message);
}

const AGAIN = 'start its run again (Actions, Engine release, Re-run), or read "A release that stopped" in RELEASING.md';

/** Every earlier release is finished and has its section, and every older section was released. */
function checkEarlier(older, earlier, state) {
  const sections = new Set(older.map(({ number }) => number));
  const released = new Set(earlier.map(({ number }) => number));
  for (const release of earlier) {
    const { number, commit } = release;
    refuseUnless(isComplete(release, state), `${number} (commit ${commit}) is not finished: ${AGAIN}.`);
    refuseUnless(sections.has(number), `CHANGELOG.md has no section for ${number}, which is released.`);
  }
  for (const { number } of older) {
    refuseUnless(released.has(number), `${number} was never released: move its notes up, or take the section out.`);
  }
}

/** Where a moving name leads must be known, or nobody could tell what is newer. */
export function checkName(name, now) {
  const isKnown = now === null || now.position > 0;
  refuseUnless(isKnown, `:${name} leads to ${now?.digest}, which no release made. Find out who moved it.`);
}

const isSameSection = (a, b) => a.number === b?.number && a.date === b.date && a.notes === b.notes;

/** A number that nothing has yet: higher and later than every other one, and still wanted by main. */
async function checkNew({ section, commit, position, mainSections, state, registry }) {
  const { number } = section;
  const isWanted = isSameSection(section, mainSections[0]);
  refuseUnless(
    isWanted,
    `CHANGELOG.md on main does not ask for this ${number} any more. A newer run does what it asks.`,
  );
  for (const other of state.known) {
    refuseUnless(compareNumbers(number, other.number) > 0, `${number} is not higher than ${other.number}.`);
    refuseUnless(position > other.position, `Commit ${commit} is not newer than the one of ${other.number}.`);
  }
  const image = await registry.digestOf(number);
  refuseUnless(image === null, `The image :${number} exists without a tag v${number}. Find out who made it.`);
}

/** A number that has a tag goes on, from any run, with the commit and the image that the tag names. */
function checkTagged({ number, digest, image, commit, position, page }) {
  refuseUnless(digest !== null, `The tag v${number} was not made by a release. Find out who made it.`);
  refuseUnless(position > 0, `The tag v${number} names ${commit}, which is not a commit of main.`);
  refuseUnless(image === null || image === digest, `:${number} leads to ${image}, but its tag names ${digest}.`);
  refuseUnless(image !== null || page === null, `${number} is published, but its image :${number} is gone.`);
}

/**
 * `{ kind: 'nothing', why }`, or `{ kind: 'release', … }` with the section, the commit and position of the release (of
 * its tag, if it has one), `digest` (the image that the tag names; null: a candidate must be built) and `releases` for
 * the list, the newest first. Anything else is a Refusal.
 */
export async function decide({ sections, mainSections, commit, history, state, registry }) {
  const [section, ...older] = sections;
  if (!section) return { kind: 'nothing', why: 'CHANGELOG.md has no section with a number.' };
  const tagged = state.known.find(({ number }) => number === section.number);
  if (tagged && isComplete(tagged, state)) return { kind: 'nothing', why: `${section.number} is released already.` };

  const here = { commit, position: positionOf(history, commit) };
  refuseUnless(here.position > 0, `${commit} is not a commit of main (first parents).`);
  for (const [name, now] of Object.entries(state.names)) checkName(name, now);
  if (tagged) checkTagged(tagged);
  else await checkNew({ section, ...here, mainSections, state, registry });
  const earlier = state.known.filter(({ number }) => compareNumbers(number, section.number) < 0);
  checkEarlier(older, earlier, state);

  const placed = earlier.map((release) => ({
    ...older.find(({ number }) => number === release.number),
    commit: release.commit,
    position: release.position,
  }));
  const place = tagged ? { commit: tagged.commit, position: tagged.position } : here;
  const releases = [{ ...section, ...place }, ...placed];
  return { kind: 'release', section, ...place, digest: tagged?.digest ?? null, releases };
}
