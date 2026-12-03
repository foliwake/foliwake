// Upstream freshness: the Drupal freshness endpoint, read
// through the engine's approved fetch (pinned, checked addresses; a private
// host only when the operator listed it in `freshness.allowPrivateHosts`; no
// redirects for a request carrying the token). Any failure to obtain a valid
// proof is CANNOT_VERIFY: fail closed, never treated as a deletion.
import { createApprovedFetch } from '../sources/approved-fetch.js';
import type { FreshnessConfig } from './config.js';
import type { FreshnessProof, ListMember, ListProof, PageRef, ProofInputs, RelatedProof } from './store.js';

export const FRESHNESS_PROTOCOL = 'foliwake-freshness/1';
const MAX_PROOF_BYTES = 64 * 1024;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export type GateCode = 'PENDING_DRAFT' | 'SOURCE_CHANGED' | 'CANNOT_VERIFY';

/** A refused freshness gate; the message is actionable and contains no secret. */
export class FreshnessError extends Error {
  constructor(
    readonly code: GateCode,
    message: string,
  ) {
    super(message);
    this.name = 'FreshnessError';
  }
}

export const RECOVERY: Readonly<Record<GateCode, string>> = {
  PENDING_DRAFT: 'Publish or promote the newer revision in Drupal, then Update preview and review again. An older version is never published.',
  SOURCE_CHANGED: 'Update preview and review again.',
  CANNOT_VERIFY: 'Nothing was published. Try again when the Drupal freshness endpoint answers; the reviewed version is kept.',
};

/** Article proofs (`/foliwake/v1/freshness/{uuid}/{lang}`) plus `list(lang)` (`/foliwake/v1/freshness/list/{lang}`). */
export type FreshnessReader = ((page: PageRef) => Promise<FreshnessProof>) & { list(lang: string): Promise<ListProof> };

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const intOrNull = (v: unknown): number | null | undefined => (v === null ? null : typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const HEX = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const aliasOf = (v: unknown): string | null | undefined => (v === null || v === undefined ? null : typeof v === 'string' && v.startsWith('/') ? v : undefined);

// §1 binding inputs: what the digest covers, structured so the engine can check them
// against the snapshot it consumed. Throws a plain message for parseProof to wrap.
function parseInputs(raw: unknown): ProofInputs | string {
  if (!isRecord(raw)) return '`inputs` is missing';
  const node = raw.node;
  if (!isRecord(node)) return '`inputs.node` is missing';
  const nid = intOrNull(node.nid);
  const vid = intOrNull(node.vid);
  const alias = aliasOf(node.alias);
  if (nid === undefined || nid === null || vid === undefined || vid === null) return '`inputs.node.nid`/`vid` are not whole numbers';
  if (alias === undefined) return '`inputs.node.alias` is not a path';
  if (typeof node.langcode !== 'string' || typeof node.status !== 'boolean') return '`inputs.node.langcode`/`status` are missing';
  if (!Array.isArray(raw.links) || !Array.isArray(raw.media)) return '`inputs.links` and `inputs.media` must be lists';
  const links = [];
  for (const l of raw.links) {
    if (!isRecord(l) || typeof l.uuid !== 'string' || !UUID.test(l.uuid)) return 'an `inputs.links` entry has no uuid';
    const la = aliasOf(l.alias);
    const ln = intOrNull(l.nid ?? null);
    if (la === undefined || ln === undefined) return 'an `inputs.links` entry has an invalid alias or nid';
    links.push({ uuid: l.uuid, nid: ln, alias: la });
  }
  // v2 (additive): raw-value hashes, `changed`, the body format, and per media the file UUID and raw alt.
  const v2 = raw.v === 2;
  if (raw.v !== undefined && raw.v !== null && !v2) return '`inputs.v` is not 2';
  const media: ProofInputs['media'] = [];
  for (const m of raw.media) {
    if (!isRecord(m) || typeof m.sha256 !== 'string' || !HEX.test(m.sha256)) return 'an `inputs.media` entry has no sha256 of the current bytes';
    const entry: ProofInputs['media'][number] = { uuid: typeof m.uuid === 'string' ? m.uuid : null, role: typeof m.role === 'string' ? m.role : null, alt: typeof m.alt === 'string' ? m.alt : null, file_uri: typeof m.file_uri === 'string' ? m.file_uri : null, mime: typeof m.mime === 'string' ? m.mime : null, sha256: m.sha256 };
    if (v2) {
      if (typeof m.file_uuid !== 'string' || !UUID.test(m.file_uuid)) return 'an `inputs.media` entry (v2) has no file_uuid';
      if (m.alt_raw !== null && typeof m.alt_raw !== 'string') return 'an `inputs.media` entry (v2) has no alt_raw (string or null)';
      entry.file_uuid = m.file_uuid;
      entry.alt_raw = m.alt_raw as string | null;
    }
    media.push(entry);
  }
  const out: ProofInputs = { node: { nid, vid, langcode: node.langcode, status: node.status, alias }, links, media };
  if (v2) {
    const changed = intOrNull(node.changed);
    if (changed === undefined || changed === null) return '`inputs.node.changed` (v2) is not a whole number';
    if (typeof node.title_sha256 !== 'string' || !HEX.test(node.title_sha256)) return '`inputs.node.title_sha256` (v2) is not 64 hex';
    if (node.body_sha256 !== null && (typeof node.body_sha256 !== 'string' || !HEX.test(node.body_sha256))) return '`inputs.node.body_sha256` (v2) is not 64 hex or null';
    if (node.body_format !== null && typeof node.body_format !== 'string') return '`inputs.node.body_format` (v2) is not a string or null';
    out.v = 2;
    Object.assign(out.node, { changed, title_sha256: node.title_sha256, body_sha256: node.body_sha256 as string | null, body_format: node.body_format as string | null });
  }
  return out;
}

/** Validates a list freshness answer (§10); throws CANNOT_VERIFY for anything malformed. */
export function parseListProof(body: unknown, lang: string): ListProof {
  const bad = (why: string): never => {
    throw new FreshnessError('CANNOT_VERIFY', `The Drupal list freshness answer (${lang}) is not usable: ${why}. ${RECOVERY.CANNOT_VERIFY}`);
  };
  if (!isRecord(body)) return bad('not a JSON object');
  if (body.protocol !== FRESHNESS_PROTOCOL || body.kind !== 'list') return bad(`protocol is not ${FRESHNESS_PROTOCOL} (kind list)`);
  if (body.langcode !== lang) return bad('it names another language');
  if (typeof body.digest !== 'string' || !DIGEST.test(body.digest)) return bad('`digest` is not sha256:<64 hex>');
  if (!Array.isArray(body.members)) return bad('`members` is not a list');
  if (body.v !== undefined && body.v !== null && body.v !== 2) return bad('`v` is not 2');
  const v2 = body.v === 2;
  const members: ListMember[] = [];
  for (const m of body.members) {
    if (!isRecord(m) || typeof m.uuid !== 'string' || !UUID.test(m.uuid)) return bad('a member has no uuid');
    const vid = intOrNull(m.vid);
    const nid = intOrNull(m.nid ?? null);
    const alias = aliasOf(m.alias);
    if (vid === undefined || vid === null || nid === undefined || alias === undefined) return bad('a member has an invalid vid, nid or alias');
    if (typeof m.title !== 'string') return bad('a member has no title');
    const sum = m.summary_sha256 ?? null;
    const lead = m.lead_media_sha256 ?? null;
    if ((sum !== null && (typeof sum !== 'string' || !HEX.test(sum))) || (lead !== null && (typeof lead !== 'string' || !HEX.test(lead)))) return bad('a member hash is not 64 hex');
    const member: ListMember = { uuid: m.uuid, nid, vid, alias, title: m.title, summary_sha256: sum as string | null, lead_media_sha256: lead as string | null };
    if (v2) {
      const changed = intOrNull(m.changed);
      if (changed === undefined || changed === null) return bad('a member (v2) has no changed time');
      if (typeof m.title_sha256 !== 'string' || !HEX.test(m.title_sha256)) return bad('a member (v2) has no title_sha256');
      if (m.body_sha256 !== null && (typeof m.body_sha256 !== 'string' || !HEX.test(m.body_sha256))) return bad('a member (v2) body_sha256 is not 64 hex or null');
      if (m.body_format !== null && typeof m.body_format !== 'string') return bad('a member (v2) body_format is not a string or null');
      if (m.lead_file_uuid !== null && (typeof m.lead_file_uuid !== 'string' || !UUID.test(m.lead_file_uuid))) return bad('a member (v2) lead_file_uuid is not a UUID or null');
      if (m.lead_alt_raw !== null && typeof m.lead_alt_raw !== 'string') return bad('a member (v2) lead_alt_raw is not a string or null');
      Object.assign(member, { changed, title_sha256: m.title_sha256, body_sha256: m.body_sha256, body_format: m.body_format, lead_file_uuid: m.lead_file_uuid, lead_alt_raw: m.lead_alt_raw });
    }
    members.push(member);
  }
  return { protocol: FRESHNESS_PROTOCOL, kind: 'list', ...(v2 ? { v: 2 as const } : {}), langcode: lang, members, digest: body.digest, observed_at: typeof body.observed_at === 'string' ? body.observed_at : null };
}

/** Same list state: digest and every member field in order. */
export function sameListProof(a: ListProof, b: ListProof): boolean {
  return a.digest === b.digest && JSON.stringify(a.members) === JSON.stringify(b.members);
}

/** A new list proof against the stored one (§10): any membership, order or displayed-field change → SOURCE_CHANGED. */
export function assertListFresh(reviewed: ListProof, current: ListProof, what: string): void {
  if (!sameListProof(reviewed, current)) {
    throw new FreshnessError('SOURCE_CHANGED', `The ${what} changed in Drupal since the preview (an article was published, unpublished, re-ordered or edited). ${RECOVERY.SOURCE_CHANGED}`);
  }
}

/** Validates a freshness response body; throws CANNOT_VERIFY for anything malformed. */
export function parseProof(body: unknown, page: PageRef): FreshnessProof {
  const bad = (why: string): never => {
    throw new FreshnessError('CANNOT_VERIFY', `The Drupal freshness answer for ${page.uuid} (${page.lang}) is not usable: ${why}. ${RECOVERY.CANNOT_VERIFY}`);
  };
  if (!isRecord(body)) return bad('not a JSON object');
  if (body.protocol !== FRESHNESS_PROTOCOL) return bad(`protocol is not ${FRESHNESS_PROTOCOL}`);
  if (body.uuid !== page.uuid || body.langcode !== page.lang) return bad('it names another node or language');
  if (typeof body.eligible !== 'boolean') return bad('`eligible` is missing');
  const nid = intOrNull(body.nid ?? null);
  const def = intOrNull(body.default_revision ?? null);
  const latest = intOrNull(body.latest_revision ?? null);
  if (nid === undefined || def === undefined || latest === undefined) return bad('revision fields are not whole numbers');
  if (typeof (body.pending_draft ?? false) !== 'boolean') return bad('`pending_draft` is not a boolean');
  const digest = body.digest ?? null;
  if (digest !== null && (typeof digest !== 'string' || !DIGEST.test(digest))) return bad('`digest` is not sha256:<64 hex>');
  if (body.eligible && (digest === null || def === null || latest === null)) return bad('an eligible page needs a digest and its revisions');
  let inputs: ProofInputs | null = null;
  if (body.eligible) {
    const parsed = parseInputs(body.inputs);
    if (typeof parsed === 'string') return bad(parsed);
    if (parsed.node.vid !== def) return bad('`inputs.node.vid` is not the default revision');
    inputs = parsed;
  }
  const observed = body.observed_at ?? null;
  return {
    protocol: FRESHNESS_PROTOCOL,
    uuid: page.uuid,
    langcode: page.lang,
    nid,
    eligible: body.eligible,
    default_revision: def,
    latest_revision: latest,
    pending_draft: (body.pending_draft as boolean | undefined) ?? false,
    digest: digest as string | null,
    inputs,
    observed_at: typeof observed === 'string' ? observed : null,
  };
}

/**
 * The freshness reader of one connection. `token` is sent as a bearer token
 * and never appears in an error message.
 */
export function createFreshnessReader(config: FreshnessConfig, token: string): FreshnessReader {
  const where = new URL(config.baseUrl);
  async function getJson(route: string, what: string): Promise<unknown> {
    const signal = AbortSignal.timeout(config.timeoutMs);
    const fetch = createApprovedFetch({
      signal,
      deadline: Date.now() + config.timeoutMs,
      limits: { maxItems: 1, maxPageBytes: MAX_PROOF_BYTES, maxMediaBytes: MAX_PROOF_BYTES, maxRequests: 4 },
      budget: { requests: 0 },
      policy: { allowHosts: config.allowPrivateHosts },
      secrets: [token],
    });
    let response: Response;
    try {
      response = await fetch(`${config.baseUrl}${route}`, { method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
    } catch (error) {
      // Approved-fetch messages name scheme and host at most (never path, headers or token).
      const detail = error instanceof Error ? error.message : 'request failed';
      throw new FreshnessError('CANNOT_VERIFY', `Cannot verify the freshness of ${what} with Drupal (${where.host}): ${detail}. ${RECOVERY.CANNOT_VERIFY}`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new FreshnessError('CANNOT_VERIFY', `Drupal (${where.host}) refused the freshness token (HTTP ${response.status}). Check the freshness token settings. ${RECOVERY.CANNOT_VERIFY}`);
    }
    if (response.status !== 200) {
      throw new FreshnessError('CANNOT_VERIFY', `Drupal (${where.host}) answered the freshness request for ${what} with HTTP ${response.status}. ${RECOVERY.CANNOT_VERIFY}`);
    }
    try {
      return await response.json();
    } catch {
      throw new FreshnessError('CANNOT_VERIFY', `Drupal (${where.host}) answered the freshness request for ${what} with invalid JSON. ${RECOVERY.CANNOT_VERIFY}`);
    }
  }
  const article = async (page: PageRef): Promise<FreshnessProof> =>
    parseProof(await getJson(`/foliwake/v1/freshness/${encodeURIComponent(page.uuid)}/${encodeURIComponent(page.lang)}`, `node ${page.uuid} (${page.lang})`), page);
  return Object.assign(article, {
    list: async (lang: string): Promise<ListProof> => parseListProof(await getJson(`/foliwake/v1/freshness/list/${encodeURIComponent(lang)}`, `the ${lang} article list`), lang),
  });
}

/** Whether two proofs describe the same upstream state (§6 step 2: P1 = P2). */
export function sameProof(a: FreshnessProof, b: FreshnessProof): boolean {
  return a.eligible === b.eligible && a.pending_draft === b.pending_draft && a.digest === b.digest && a.latest_revision === b.latest_revision && a.default_revision === b.default_revision;
}

/** §6: a new proof P against the reviewed proof P2; throws PENDING_DRAFT / SOURCE_CHANGED. */
export function assertFresh(reviewed: FreshnessProof, current: FreshnessProof): void {
  const page = `${current.uuid} (${current.langcode})`;
  if (!current.eligible) {
    throw new FreshnessError('SOURCE_CHANGED', `Node ${page} is no longer an eligible published article in Drupal. ${RECOVERY.SOURCE_CHANGED}`);
  }
  if (current.pending_draft) {
    throw new FreshnessError('PENDING_DRAFT', `Node ${page} has a newer unpublished revision (${current.latest_revision}) than its published revision (${current.default_revision}). ${RECOVERY.PENDING_DRAFT}`);
  }
  if (current.latest_revision !== reviewed.latest_revision || current.default_revision !== reviewed.default_revision) {
    throw new FreshnessError('SOURCE_CHANGED', `Node ${page} was saved again in Drupal (revision ${current.latest_revision}; the reviewed preview has revision ${reviewed.latest_revision}). ${RECOVERY.SOURCE_CHANGED}`);
  }
  if (current.digest !== reviewed.digest) {
    throw new FreshnessError('SOURCE_CHANGED', `The content or a file of node ${page} changed in Drupal since the preview (digest differs). ${RECOVERY.SOURCE_CHANGED}`);
  }
}

/** Reads a fresh proof for every page and checks it against the reviewed proofs (one call per page, sequentially). */
export async function checkFreshness(read: FreshnessReader, reviewed: ReadonlyArray<{ uuid: string; lang: string; proof: FreshnessProof }>, pages: readonly PageRef[]): Promise<void> {
  for (const page of pages) {
    const stored = reviewed.find((r) => r.uuid === page.uuid && r.lang === page.lang);
    if (!stored) throw new FreshnessError('SOURCE_CHANGED', `Page ${page.uuid} (${page.lang}) has no reviewed freshness proof. ${RECOVERY.SOURCE_CHANGED}`);
    assertFresh(stored.proof, await read(page));
  }
}

/** §10: every selected related page against its stored proof; a page without one is RELATED_NOT_VERIFIABLE. */
export async function checkRelated(read: FreshnessReader, target: { related: ReadonlyArray<{ pageId: string; path: string; proof: RelatedProof | null; notVerifiable: string | null }> }, selected: readonly string[]): Promise<void> {
  for (const id of selected) {
    const page = target.related.find((r) => r.pageId === id);
    if (!page) throw new FreshnessError('SOURCE_CHANGED', `Page ${id} is not a related page of this review. ${RECOVERY.SOURCE_CHANGED}`);
    if (!page.proof) throw new RelatedNotVerifiable(page.path, page.notVerifiable);
    try {
      if (page.proof.kind === 'article') assertFresh(page.proof.proof, await read({ uuid: page.proof.uuid, lang: page.proof.lang }));
      else assertListFresh(page.proof.proof, await read.list(page.proof.lang), `article list ${page.path}`);
    } catch (error) {
      if (error instanceof FreshnessError) throw new FreshnessError(error.code, `Related page ${page.path}: ${error.message}`);
      throw error;
    }
  }
}

/** A related page without a freshness proof cannot be selected for publication. */
export class RelatedNotVerifiable extends Error {
  readonly code = 'RELATED_NOT_VERIFIABLE';
  constructor(
    readonly path: string,
    reason: string | null,
  ) {
    super(`Related page ${path} cannot be published from this review: its freshness cannot be verified (${reason ?? 'no proof'}). Publish it from its own update, or leave it unselected.`);
    this.name = 'RelatedNotVerifiable';
  }
}

/**
 * A reader bounded by a total budget across all its requests (one command's
 * freshness reads): each request gets at most the remaining budget; an
 * exhausted budget is CANNOT_VERIFY (fail closed).
 */
export function budgetedReader(read: FreshnessReader, budgetMs: number): FreshnessReader {
  let used = 0;
  const bounded = async <T>(fn: () => Promise<T>, what: string): Promise<T> => {
    const left = budgetMs - used;
    if (left <= 0) throw new FreshnessError('CANNOT_VERIFY', `The freshness checks of this command took longer than ${budgetMs} ms in total (${what}). ${RECOVERY.CANNOT_VERIFY}`);
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        fn(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new FreshnessError('CANNOT_VERIFY', `The freshness checks of this command took longer than ${budgetMs} ms in total (${what}). ${RECOVERY.CANNOT_VERIFY}`)), left);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      used += Date.now() - started;
    }
  };
  const article = (page: PageRef) => bounded(() => read(page), `node ${page.uuid}`);
  return Object.assign(article, { list: (lang: string) => bounded(() => read.list(lang), `the ${lang} list`) });
}
