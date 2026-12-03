// Branch names, labels and store keys (releases
// contract §3.4.1). A branch name is stored and compared exactly; its label is
// a derived, never-decoded key segment and host label.
import type { CodeReleaseId, OperationId } from '@foliwake/versioned-repository/foliwake-records';
import { sha256Hex } from '@foliwake/versioned-repository/canonical';
import { StoreError } from '@foliwake/versioned-repository/store';
import type { Store, StoreToken } from '@foliwake/versioned-repository/store';

/** `<slug>--<8 hex>`: the store key segment and host label of a branch (LABEL_PATTERN). */
export type BranchLabel = `${string}--${string}`;
/** `sel_<32 hex>`: one immutable selection record of a branch. */
export type SelectionId = `sel_${string}`;

/** branches/<label>/ref.json: the branch's current committed selection. */
export interface BranchRefRecord {
  schema: 'branch-ref/1';
  branch: string;
  generation: number;
  selection: SelectionId;
  operation: OperationId;
  committed_at: string;
  /**
   * Set by `branch delete` (same generation and selection, new body): the
   * branch is retired and no host serves it. A later `branch update` revives
   * it with a new selection whose parent is the retired head.
   */
  retired?: BranchRetirement;
  /**
   * Deployment ordering (hosted branch previews): the sequence of the last
   * update or delete that carried one (e.g. the GitHub Actions run id). A
   * request with a lower (or, for another target, equal) sequence is refused
   * as superseded, so a delayed older workflow run cannot overwrite a newer
   * branch revision or retire a newer revival. Absent: no ordered request yet.
   */
  sequence?: number;
  /**
   * The deletions that recorded a newer sequence on an already retired ref
   * (`branch delete --sequence`), oldest first, at most 32: which request wrote
   * which sequence, for recovery. A revival's intent keeps the log it replaced.
   */
  sequence_log?: SequenceLogEntry[];
}

export interface SequenceLogEntry {
  sequence: number;
  operation: OperationId;
}

export type BranchOperationKind = 'branch_select' | 'branch_bootstrap';

/** branches/<label>/selections/<sel>.json (immutable). */
export interface BranchSelectionRecord {
  schema: 'branch-selection/1';
  branch: string;
  code_release: CodeReleaseId;
  /** `git:<sha>`; null only for a bootstrap from a live site whose committed releases never recorded one. */
  source_revision: string | null;
  parent: SelectionId | null;
  operation: { id: OperationId; kind: BranchOperationKind };
  created_at: string;
}

/** A branch reference with its store token (the CAS precondition). */
export interface FoundBranchRef {
  ref: BranchRefRecord;
  token: StoreToken;
}

export type SelectionReader = (store: Pick<Store, 'get'>, label: BranchLabel, selectionId: SelectionId) => Promise<BranchSelectionRecord>;

/** One committed selection, newest first in committedHistory. */
export interface HistoryItem {
  selection: SelectionId;
  record: BranchSelectionRecord;
  generation: number;
}

export const DEFAULT_BRANCH = 'main';

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const SLUG_MAX = 40;
// slug (no "--" inside, no leading/trailing "-") + "--" + 8 hex.
export const LABEL_PATTERN = /^(?:[a-z0-9]|[a-z0-9](?:[a-z0-9]|-(?!-))*[a-z0-9])--[0-9a-f]{8}$/;
export const SELECTION_ID_PATTERN = /^sel_[0-9a-f]{32}$/;
export const CODE_ID_PATTERN = /^cd_[0-9a-f]{32,64}$/;
export const SOURCE_REVISION_PATTERN = /^git:(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const EXPECTED_VERSION_PATTERN = /^(sr_[0-9a-f]{32})(?:@(cd_[0-9a-f]{32,64}))?$/;

/** What a branch host names for `publish --expect`: the preview release and the code it was shown with. */
export function branchReviewTarget(previewRelease: string, codeRelease: string): string {
  return `${previewRelease}@${codeRelease}`;
}

/**
 * The value of `publish --expect`: `sr_…` is the plain preview host's pair, `sr_…@cd_…` what a
 * branch host showed. Null when it is neither.
 */
export function parseExpectedVersion(value: string): { preview: string; code?: string } | null {
  const match = EXPECTED_VERSION_PATTERN.exec(value);
  if (!match) return null;
  const [, preview, code] = match;
  if (preview === undefined) return null;
  if (code === undefined) return { preview };
  return { preview, code };
}

/** Reason the name is not a valid branch name, or null. */
export function branchNameProblem(name: unknown): string | null {
  if (typeof name !== 'string') return 'the branch name must be a string';
  if (!NAME_PATTERN.test(name)) {
    return 'use 1-100 characters from A-Z a-z 0-9 . _ / -, starting with a letter or digit';
  }
  if (name.includes('..')) return 'it must not contain ".."';
  if (name.includes('//')) return 'it must not contain "//"';
  if (name.endsWith('/')) return 'it must not end with "/"';
  if (name.endsWith('.')) return 'it must not end with "."';
  // Git-style component rules: no hidden components, no ".lock" components.
  for (const part of name.split('/')) {
    if (part.startsWith('.')) return 'no path component may start with "."';
    if (part.endsWith('.lock')) return 'no path component may end with ".lock"';
  }
  return null;
}

export function isValidBranchName(name: unknown): name is string {
  return branchNameProblem(name) === null;
}

/**
 * `feature/hero` → `feature-hero--<8 hex of sha256("feature/hero")>`.
 * Slug: lowercase, every run outside [a-z0-9] → "-", trimmed of "-", cut to 40
 * characters (and trimmed again, so a cut never leaves a trailing "-").
 */
export function branchLabel(name: unknown): BranchLabel {
  const problem = branchNameProblem(name);
  if (problem !== null || typeof name !== 'string') throw new TypeError(`Invalid branch name ${JSON.stringify(name)}: ${problem}`);
  return `${branchSlug(name)}--${sha256Hex(Buffer.from(name, 'utf8')).slice(0, 8)}`;
}

export function isValidLabel(label: unknown): label is BranchLabel {
  return typeof label === 'string' && label.length <= SLUG_MAX + 10 && LABEL_PATTERN.test(label);
}

function assertLabel(label: unknown): asserts label is BranchLabel {
  if (!isValidLabel(label)) throw new TypeError(`Invalid branch label ${JSON.stringify(label)}`);
}

export const branchRefKey = (label: unknown): string => {
  assertLabel(label);
  return `branches/${label}/ref.json`;
};

export const selectionKey = (label: unknown, selectionId: string): string => {
  assertLabel(label);
  if (!SELECTION_ID_PATTERN.test(selectionId)) throw new TypeError(`Invalid selection id ${JSON.stringify(selectionId)}`);
  return `branches/${label}/selections/${selectionId}.json`;
};

/** A selection ID of the expected form (SELECTION_ID_PATTERN). */
export function isSelectionId(value: unknown): value is SelectionId {
  return typeof value === 'string' && SELECTION_ID_PATTERN.test(value);
}

/** A code release ID as branch selections accept it (CODE_ID_PATTERN). */
export function isBranchCodeId(value: unknown): value is CodeReleaseId {
  return typeof value === 'string' && CODE_ID_PATTERN.test(value);
}

function parseJson(key: string, body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new StoreError('integrity', `${key} is not valid JSON`);
  }
}

/** Current branch reference: {ref, token} or null when the branch does not exist. Throws StoreError. */
export async function readBranchRef(store: Pick<Store, 'get'>, label: BranchLabel): Promise<FoundBranchRef | null> {
  const key = branchRefKey(label);
  const result = await store.get(key);
  if (result.status !== 'ok') return null;
  // Branch refs are written only by the branch manager's CAS (from a record it
  // built); their shape is trusted, as before: the one assertion for refs.
  return { ref: parseJson(key, result.body) as BranchRefRecord, token: result.token };
}

/** Immutable selection record. A missing record on a committed chain is a StoreError('integrity'). */
export async function readSelection(store: Pick<Store, 'get'>, label: BranchLabel, selectionId: SelectionId): Promise<BranchSelectionRecord> {
  const key = selectionKey(label, selectionId);
  const result = await store.get(key);
  if (result.status !== 'ok') throw new StoreError('integrity', `Selection ${key} is missing from the store`);
  // Immutable records written create-only by the branch manager; trusted as
  // before: the one assertion for selections.
  return parseJson(key, result.body) as BranchSelectionRecord;
}

/**
 * Committed selection history, newest first: [{ selection, record, generation }].
 * Walks `parent` from the reference (optionally stopping before `stopAt`).
 */
export async function committedHistory(
  store: Pick<Store, 'get'>,
  label: BranchLabel,
  { ref = undefined, stopAt = null, read = readSelection }: { ref?: BranchRefRecord | null | undefined; stopAt?: SelectionId | null; read?: SelectionReader } = {},
): Promise<HistoryItem[]> {
  const head = ref === undefined ? (await readBranchRef(store, label))?.ref ?? null : ref;
  if (!head) return [];
  const out: HistoryItem[] = [];
  let id: SelectionId | null = head.selection;
  let generation = head.generation;
  const seen = new Set<SelectionId>();
  while (id && id !== stopAt) {
    if (seen.has(id)) throw new StoreError('integrity', `Selection history of ${label} has a cycle at ${id}`);
    seen.add(id);
    const record = await read(store, label, id);
    out.push({ selection: id, record, generation });
    id = record.parent;
    generation -= 1;
  }
  return out;
}

/** Every code release ID in the committed selection history of a branch (empty set if none). */
export async function committedCodeIds(store: Pick<Store, 'get'>, label: BranchLabel): Promise<Set<CodeReleaseId>> {
  return new Set((await committedHistory(store, label)).map((item) => item.record.code_release));
}

// ---------------------------------------------------------------- readable hosts
// Frontend branch previews (website/guide/branch-previews.md): besides
// its canonical label `<slug>--<8 hex>` (always unique, always served), a
// branch may own the readable host name `<slug>` (e.g. `feature-hero` for
// `feature/hero`), so `feature-hero.<previewBaseHost>` selects it. Readable
// names never contain "--", so they can never be mistaken for a label. The
// mapping is an explicit store record (`branch-hosts/<name>.json`), claimed
// create-only by the first branch whose slug it is; a second branch with the
// same slug (`feature-hero` after `feature/hero`, `Feature/Hero`, …) keeps
// only its canonical label host. Records are never deleted: a released name
// is CAS-updated to `state: "released"` and can be claimed again.
//
// Ownership is tied to the branch incarnation: `generation` is the branch-ref
// generation the claim was made for. Every successful select/bootstrap renews
// the record to its own (newer) generation by CAS, so a delayed release from
// a deletion of an older incarnation (whose generation it retired) neither
// matches the record nor its token, and cannot take the host from a revived
// branch. Records written before this field existed carry no generation; they
// are treated as belonging to whatever incarnation existed then (releasable
// by its deletion) and are renewed with a generation on the next claim.

/** `branch-hosts/<name>.json`: who owns a readable host name. */
export interface BranchHostRecord {
  schema: 'branch-host/1';
  host: string;
  branch: string;
  label: BranchLabel;
  state: 'active' | 'released';
  /** Branch-ref generation the host was claimed/renewed for. */
  generation: number;
  operation: OperationId;
  at: string;
}

/** The retirement marker of a deleted branch (branch-ref/1 `retired`). */
export interface BranchRetirement {
  operation: OperationId;
  at: string;
}

// slug without "--", 1-40 characters (one DNS label, far below 63).
export const READABLE_HOST_PATTERN = /^(?:[a-z0-9]|[a-z0-9](?:[a-z0-9]|-(?!-))*[a-z0-9])$/;

/**
 * Host names a branch never claims: infrastructure-looking names that a
 * wildcard DNS record would otherwise hand to whichever branch is slugged so.
 */
export const RESERVED_HOST_NAMES: ReadonlySet<string> = new Set([
  'admin', 'api', 'app', 'assets', 'auth', 'cdn', 'code', 'dashboard', 'demo', 'dev', 'docs', 'drupal', 'ftp',
  'live', 'localhost', 'login', 'mail', 'media', 'ns', 'ns1', 'ns2', 'origin', 'preview', 'smtp', 'static', 'status', 'www',
]);

/** The slug part of a label (see branchLabel); exported for readable host names. */
export function branchSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
}

/** A syntactically valid readable host name (not a label, not reserved). */
export function isReadableHostName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= SLUG_MAX && READABLE_HOST_PATTERN.test(value) && !RESERVED_HOST_NAMES.has(value);
}

/** The readable host name a branch would claim, or null when its slug is reserved. */
export function readableHostName(name: unknown): string | null {
  const problem = branchNameProblem(name);
  if (problem !== null || typeof name !== 'string') throw new TypeError(`Invalid branch name ${JSON.stringify(name)}: ${problem}`);
  const slug = branchSlug(name);
  return isReadableHostName(slug) ? slug : null;
}

export const branchHostKey = (host: unknown): string => {
  if (!isReadableHostName(host)) throw new TypeError(`Invalid readable host name ${JSON.stringify(host)}`);
  return `branch-hosts/${host}.json`;
};

// ---------------------------------------------------------------- site branch hosts
// Hosted frontend branch previews (website/guide/branch-previews.md):
// `<name>--<site>.<branchHostDomain>`, e.g. `berry-demo--shop.example.com`.
// A site opts in explicitly (`branchHostDomain` in its configuration); the
// host never selects anything by itself: `<site>` must be a configured site
// with that domain, and `<name>` is resolved inside that site's own store
// only (its explicit branch-hosts record, or its branch ref), so a supplied
// host name cannot reach another site's branches.
//
// Rules (one DNS label, at most 63 characters):
// - `<name>--<site>` (one "--"), or `<name>--<site>--<org>` (two: see
//   website/guide/code-rollout.md), where
//   `<org>` is the host label of the site's organisation (same rule as `<site>`);
//   a branch whose name does not fit with the org keeps its exact two-part host;
// - `<site>`: the site id, 1-12 characters, [a-z0-9] and single "-", no
//   leading/trailing "-" (checked when a site enables a branch host domain);
// - `<name>` is either
//   (a) the branch's readable host name (`feature-hero`, 1-40 characters, see
//       READABLE_HOST_PATTERN and RESERVED_HOST_NAMES), when the branch owns
//       it (first claimant wins, stored record) and it is usable here: not
//       exactly 2 characters (`ab--site` would be a reserved "R-LDH" label,
//       RFC 5891, reserved LDH labels) and not ending in "-<8 hex>" (that form is (b)); or
//   (b) the hash-suffixed fallback `<slug>-<8 hex>`, i.e. the branch label
//       `<slug>--<8 hex>` with one "-" (always available, unique per exact
//       branch name, verified against the branch ref; never claimed).
//   Longest label: 40 + 1 + 8 + 2 + 12 = 63.

export const SITE_BRANCH_HOST_SITE_MAX = 12;
export const DNS_LABEL_MAX = 63;
export const SITE_BRANCH_SITE_PATTERN = /^(?:[a-z0-9]|[a-z0-9](?:[a-z0-9]|-(?!-))*[a-z0-9])$/;
const HASH_FORM = /^((?:[a-z0-9]|[a-z0-9](?:[a-z0-9]|-(?!-))*[a-z0-9]))-([0-9a-f]{8})$/;

/** Why `siteId` cannot use `<name>--<site>` branch hosts, or null. */
export function siteBranchHostSiteProblem(siteId: unknown): string | null {
  if (typeof siteId !== 'string' || !SITE_BRANCH_SITE_PATTERN.test(siteId)) {
    return 'branch hosts <branch>--<site> need a site id of [a-z0-9] and single "-" without a leading or trailing "-"';
  }
  if (siteId.length > SITE_BRANCH_HOST_SITE_MAX) {
    return `branch hosts <branch>--<site> need a site id of at most ${SITE_BRANCH_HOST_SITE_MAX} characters (one DNS label is at most ${DNS_LABEL_MAX})`;
  }
  return null;
}

export const ORG_HOST_LABEL_MAX = SITE_BRANCH_HOST_SITE_MAX;

/** Why `org` cannot be the `<org>` of `<name>--<site>--<org>` hosts, or null. */
export function orgHostLabelProblem(org: unknown): string | null {
  if (typeof org !== 'string' || !SITE_BRANCH_SITE_PATTERN.test(org)) return 'an organisation host label is [a-z0-9] and single "-" without a leading or trailing "-"';
  if (org.length > ORG_HOST_LABEL_MAX) return `an organisation host label has at most ${ORG_HOST_LABEL_MAX} characters`;
  return null;
}

/** A readable host name that may stand before `--<site>` (rule (a) above). */
export function isSiteReadableName(name: unknown): name is string {
  return isReadableHostName(name) && name.length !== 2 && !HASH_FORM.test(name);
}

/** The hash-suffixed fallback name of a branch label: `feature-hero--3c1a9b2e` → `feature-hero-3c1a9b2e`. */
export function siteFallbackName(label: BranchLabel): string {
  const cut = label.lastIndexOf('--');
  return `${label.slice(0, cut)}-${label.slice(cut + 2)}`;
}

/**
 * The DNS label `<name>--<site>--<org>` (or `<name>--<site>` without an org) of a branch: its
 * readable host name when it owns one usable here (`host`), otherwise the hash-suffixed fallback.
 * When neither fits one label with the org (63 characters), the branch's two-part label
 * `<name>--<site>` is used: it always fits and names exactly one branch, so a name is never cut
 * into something two branches could share.
 */
export function siteBranchHostLabel(siteId: string, label: BranchLabel, host: string | null | undefined, org: string | null = null): string {
  const readable = host && isSiteReadableName(host) ? host : null;
  const fallback = siteFallbackName(label);
  if (org) {
    const suffix = `--${siteId}--${org}`;
    for (const name of [readable, fallback]) if (name && name.length + suffix.length <= DNS_LABEL_MAX) return `${name}${suffix}`;
  }
  return `${readable ?? fallback}--${siteId}`;
}

/** What one DNS label `<name>--<site>` or `<name>--<site>--<org>` names, or null when it is not one (`org` null: two parts). */
export type SiteBranchHostLabel =
  | { site: string; org: string | null; name: string; kind: 'readable'; label: null }
  | { site: string; org: string | null; name: string; kind: 'label'; label: BranchLabel };

export function parseSiteBranchHostLabel(value: unknown): SiteBranchHostLabel | null {
  if (typeof value !== 'string' || value.length > DNS_LABEL_MAX) return null;
  const parts = value.split('--');
  if (parts.length !== 2 && parts.length !== 3) return null;
  const [name, site, org = null] = parts;
  if (siteBranchHostSiteProblem(site) !== null) return null;
  if (org !== null && orgHostLabelProblem(org) !== null) return null;
  const hashed = HASH_FORM.exec(name);
  if (hashed) {
    const label = `${hashed[1]}--${hashed[2]}`;
    return isValidLabel(label) ? { site, org, name, kind: 'label', label } : null;
  }
  return isSiteReadableName(name) ? { site, org, name, kind: 'readable', label: null } : null;
}
