// What is out there of every release: its tag, its image, its page on GitHub, and the moving names.
import { compareNumbers, isNumber, lineOf } from './changelog.mjs';

/** The place of a commit on main, from 1; 0 when it is not there. `history`: main's own commits, the oldest first. */
export const positionOf = (history, commit) => history.indexOf(commit) + 1;

/** Where a moving name leads: `{ digest, position }`; null: no such name. No tag names the image: position null. */
async function movingName(registry, name, known) {
  const digest = await registry.digestOf(name);
  if (digest === null) return null;
  const release = known.find((each) => each.digest === digest);
  return { digest, position: release?.position ?? null };
}

/** The parts of one number: `image` is the digest that its exact name has, `page` its published release. */
async function releaseOf(number, { tag, page = null }, { registry, history }) {
  const { commit = null, digest = null } = tag ?? {};
  const image = await registry.digestOf(number);
  return { number, commit, digest, position: positionOf(history, commit), image, page };
}

/** `{ known, names }`: each number that has a tag or a page, the newest first, and name → where it leads now. */
export async function readState({ github, registry, history }) {
  const [tags, releases] = await Promise.all([github.tags(), github.releases()]);
  const parts = new Map(tags.map((tag) => [tag.number, { tag }]));
  for (const page of releases.filter(({ draft }) => !draft)) {
    const number = page.tag_name.replace(/^v/, '');
    parts.set(number, { ...parts.get(number), page });
  }
  const numbers = [...parts.keys()].filter(isNumber).sort((a, b) => compareNumbers(b, a));
  const known = await Promise.all(numbers.map((number) => releaseOf(number, parts.get(number), { registry, history })));
  const names = ['latest', ...new Set(numbers.map(lineOf))];
  const found = await Promise.all(names.map(async (name) => [name, await movingName(registry, name, known)]));
  return { known, names: Object.fromEntries(found) };
}

/** Whether a moving name leads to this release or to a newer one. */
const isReached = (name, position) => name?.position != null && name.position >= position;

/** Whether nothing is left to do for a release. A newer one may have the moving names since. */
export function isComplete({ number, digest, image, position, page }, { names }) {
  if (digest === null || position === 0 || image !== digest || page === null) return false;
  return isReached(names[lineOf(number)], position) && isReached(names.latest, position);
}
