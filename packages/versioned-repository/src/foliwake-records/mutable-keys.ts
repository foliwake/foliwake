// The keys of a Foliwake site that change in place (conditional writes, `putIfMatch`): the channel refs,
// branch refs, branch host claims and the named-versions record. Every other key is written once and never
// changes, so a copy of it made while the site is in use stays right; a mutable key must be copied last,
// while no writer runs. A test pins this rule to every `putIfMatch` call of the engine.
import { LIVE_KEY, PREVIEW_KEY } from './records.js';

/** The named-versions record of the site's history (src/history/names.ts). */
export const NAMED_VERSIONS_KEY = 'history/named-versions.json';

const FIXED_MUTABLE_KEYS: ReadonlySet<string> = new Set([LIVE_KEY, PREVIEW_KEY, NAMED_VERSIONS_KEY]);
/** `branches/<label>/ref.json`: a branch's ref (release-formats `branchRefKey`). */
const BRANCH_REF = /^branches\/[^/]+\/ref\.json$/;
/** `branch-hosts/<name>.json`: who holds a readable branch host name (release-formats `branchHostKey`). */
const BRANCH_HOST = /^branch-hosts\/[^/]+\.json$/;

/** Whether the object at `key` may be replaced in place; false for every write-once key. */
export function isMutableKey(key: string): boolean {
  return FIXED_MUTABLE_KEYS.has(key) || BRANCH_REF.test(key) || BRANCH_HOST.test(key);
}
