// What may be released, from CHANGELOG.md and from what GitHub has.
import { compareNumbers } from './changelog.mjs';
import { positionOf, runOf } from './state.mjs';

/** Why a run or a pull request must not go on. Its text tells the maintainer what to do. */
export class Refusal extends Error {}

export function refuseUnless(isRight, message) {
  if (!isRight) throw new Refusal(message);
}

const STOPPED = 'RELEASING.md, "A release that stopped"';

/**
 * One release at a time: only the newest section may wait for its release. Every older one has its page, or says that
 * it was given up, and no used number is missing.
 */
export function checkSections(sections, used) {
  const released = new Set(used.filter(({ page }) => page !== null).map(({ number }) => number));
  const listed = new Set(sections.map(({ number }) => number));
  for (const { number } of used) {
    refuseUnless(listed.has(number), `CHANGELOG.md has no section for ${number}, which is used already.`);
  }
  for (const { number, isGivenUp } of sections) {
    const isRight = !isGivenUp || !released.has(number);
    refuseUnless(isRight, `CHANGELOG.md says that ${number} is not released, but it has its page on GitHub.`);
  }
  const waiting = sections.slice(1).find(({ number, isGivenUp }) => !isGivenUp && !released.has(number));
  const what = `${waiting?.number} is not released yet, and there is one release at a time.`;
  const how = `Wait until its run has published it. If that run cannot go on, give the number up: ${STOPPED}.`;
  refuseUnless(!waiting, `${what} ${how}`);
}

function checkNewCommit({ number, commit, position }, used) {
  refuseUnless(position > 0, `${commit} is not a commit of main (first parents).`);
  for (const other of used) {
    const isNewer = position > other.position;
    refuseUnless(isNewer, `Commit ${commit} of ${number} is not newer than the one of ${other.number}.`);
  }
}

function checkUnused(number, own) {
  const run = own && runOf(own.tag);
  const next = `If it cannot, use the next number (${STOPPED}).`;
  const whose = run ? `Only its own run can go on, with "Re-run failed jobs": ${run}.` : 'No run made it.';
  refuseUnless(!own, `The tag v${number} exists already. ${whose} ${next}`);
}

/** `releases` for the list that servers read: this one and every earlier one, the newest first. */
function releasesFor(section, place, older, used) {
  const placeOf = (number) => {
    const { tag, position } = used.find((each) => each.number === number);
    refuseUnless(tag, `The release ${number} has a page and no tag. Find out who removed the tag.`);
    return { commit: tag.commit, position };
  };
  const earlier = older.filter(({ isGivenUp }) => !isGivenUp);
  return [{ ...section, ...place }, ...earlier.map((each) => ({ ...each, ...placeOf(each.number) }))];
}

/** `{ why }` when there is nothing to release, or `{ section, commit, position, releases }`. Else a Refusal. */
export function decide({ sections, commit, history, used }) {
  const [section, ...older] = sections;
  if (!section) return { why: 'CHANGELOG.md has no section with a number.' };
  const { number, isGivenUp } = section;
  if (isGivenUp) return { why: `${number} was given up, and there is no newer number.` };
  const own = used.find((each) => each.number === number);
  if (own?.page) return { why: `${number} is released already.` };

  checkSections(sections, used);
  checkUnused(number, own);
  const place = { commit, position: positionOf(history, commit) };
  checkNewCommit({ number, ...place }, used);
  return { section, ...place, releases: releasesFor(section, place, older, used) };
}

/** Before the tag main must still have the very section; after it, main must not have given the number up. */
export function checkWanted({ number, date, notes }, mainSections, isTagged) {
  const now = mainSections.find((each) => each.number === number);
  const isThere = now !== undefined && !now.isGivenUp;
  const isSame = isThere && now.date === date && now.notes === notes;
  const message = `CHANGELOG.md on main does not ask for this ${number} any more. This run publishes nothing more.`;
  refuseUnless(isTagged ? isThere : isSame, message);
}

/** A number that has no page yet does not come after a higher one. */
export function checkNotOvertaken(number, used) {
  const higher = used.find((each) => compareNumbers(each.number, number) > 0);
  refuseUnless(!higher, `${higher?.number} is used already, so ${number} is not published any more.`);
}
