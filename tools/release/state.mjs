// Which numbers are used: every one that has a tag or a page on GitHub. A number is released when its page is
// published. A tag alone says only that a run began to publish it.
import { compareNumbers, isNumber } from './changelog.mjs';

/** The place of a commit on main, from 1; 0 when it is not there. `history`: main's own commits, the oldest first. */
export const positionOf = (history, commit) => history.indexOf(commit) + 1;

const RUN = /^Run: (https:\/\/github\.com\/\S+)$/m;

/** The address of the run that made a tag; null when no run did. */
export const runOf = ({ message }) => RUN.exec(message ?? '')?.[1] ?? null;

const IMAGE = /^Image: ghcr\.io\/foliwake\/foliwake@(sha256:[0-9a-f]{64})$/m;

/** The digest of the image that a person approved, as the tag of the release has it; null when it has none. */
export const imageOf = (tag) => IMAGE.exec(tag?.message ?? '')?.[1] ?? null;

/** `{ number, tag, page, position }` of each used number, the newest first. `tag` and `page` may be null. */
export async function readUsed({ github, history }) {
  const [tags, releases] = await Promise.all([github.tags(), github.releases()]);
  const tagOf = new Map(tags.map((tag) => [tag.number, tag]));
  const pages = releases.filter(({ draft }) => !draft);
  const pageOf = new Map(pages.map((page) => [page.tag_name.replace(/^v/, ''), page]));
  const numbers = [...new Set([...tagOf.keys(), ...pageOf.keys()])].filter(isNumber);
  const used = numbers.map((number) => {
    const tag = tagOf.get(number) ?? null;
    return { number, tag, page: pageOf.get(number) ?? null, position: positionOf(history, tag?.commit) };
  });
  return used.sort((a, b) => compareNumbers(b.number, a.number));
}
