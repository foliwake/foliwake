// The keys of a Foliwake site that change in place (conditional writes, `putIfMatch`): the channel refs,
// branch refs, branch host claims, the named-versions record, the records of uploads (sessions, claims and
// validation receipts, src/files/upload), and the two markers of the media catalog journal (src/catalog: which
// epoch is the truth, and the head of each epoch). Every other key is written once and never changes, so a copy
// of it made while the site is in use stays right; a mutable key must be copied last, while no writer runs (a
// storage move copies no upload record at all: src/operations/storage-move/records.ts isMovedKey). A test pins
// this rule to every `putIfMatch` call of the engine.
import { LIVE_KEY, PREVIEW_KEY } from './records.js';

/** The named-versions record of the site's history (src/history/names.ts). */
export const NAMED_VERSIONS_KEY = 'history/named-versions.json';

/** Which epoch of the media catalog journal is the truth (docs/contracts/media-catalog.md §2.2). */
const CATALOG_EPOCH_KEY = 'catalog/v1/epoch.json';

const FIXED_MUTABLE_KEYS: ReadonlySet<string> = new Set([LIVE_KEY, PREVIEW_KEY, NAMED_VERSIONS_KEY, CATALOG_EPOCH_KEY]);
/** `branches/<label>/ref.json`: a branch's ref (release-formats `branchRefKey`). */
const BRANCH_REF = /^branches\/[^/]+\/ref\.json$/;
/** `branch-hosts/<name>.json`: who holds a readable branch host name (release-formats `branchHostKey`). */
const BRANCH_HOST = /^branch-hosts\/[^/]+\.json$/;

/** `uploads/up_<32 hex>.json`: an upload session, extended part by part over the token read (`sessionKey`). */
const UPLOAD_SESSION = /^uploads\/up_[0-9a-f]{32}\.json$/;
/** `uploads/claims/<sha256>.<ext>.json`: which session uploads a file; taken over when idle (`claimKey`). */
const UPLOAD_CLAIM = /^uploads\/claims\/[0-9a-f]{64}\.[a-z0-9]+\.json$/;
/** `file-facts/v1/<sha256>.json`: a validation receipt; a second checked format is added in place (`receiptKey`). */
const FILE_RECEIPT = /^file-facts\/v1\/[0-9a-f]{64}\.json$/;

/** `catalog/v1/journal/<epoch>/head.json`: the head of one journal epoch, moved upward only (`headKey`). */
const CATALOG_HEAD = /^catalog\/v1\/journal\/ep_[0-9a-hjkmnp-tv-z]{20}\/head\.json$/;

const MUTABLE_PATTERNS = [BRANCH_REF, BRANCH_HOST, UPLOAD_SESSION, UPLOAD_CLAIM, FILE_RECEIPT, CATALOG_HEAD];

/** Whether the object at `key` may be replaced in place; false for every write-once key. */
export function isMutableKey(key: string): boolean {
  return FIXED_MUTABLE_KEYS.has(key) || MUTABLE_PATTERNS.some((pattern) => pattern.test(key));
}
