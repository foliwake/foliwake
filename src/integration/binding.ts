// Bind a freshness proof to what the snapshot
// actually consumed. Comparing P1 with P2 cannot see an input that went
// A→B→A during the sync (a file overwritten in place, an alias changed and
// changed back): the sync may have read B. So after the sync the proof's
// structured `inputs` are checked against the snapshot itself, never against
// Drupal's word alone:
//
//   article  inputs.node.vid   == the vid in the connector's item revision ("n<vid>.…")
//            inputs.node.alias → the item's page path (language prefix rule)
//            inputs.links[]    ↔ the internal links of the stored document (both directions)
//            inputs.media[]    ↔ per file (observed.files: name → file uuid, role): stored bytes == current bytes
//   list     members in order ↔ the "## [title](path)" entries of the stored list document
//            member vid        == the vid of that article's item in the same snapshot
//            lead_media_sha256 == sha256 of the stored image of that entry
//
//   raw values (inputs.v 2) the connector's `observed` record of the item (what the sync actually read):
//            changed, title_sha256, body_sha256, body_format, the media set {file_uuid, sha256(alt_raw)},
//            and file by file: document image (order) → file uuid + role (observed.files) → stored bytes == Drupal's bytes
//            (a title/body/alt/format edited A→B→A WITHOUT a new revision keeps the vid; this catches it);
//            for the list page, one hash over every member's raw values in list order
//
// A mismatch is BindingMismatch (the caller retries once, then
// SOURCE_CHANGED_DURING_UPDATE). An input the engine cannot map to snapshot
// data is BindingUnmappable (fail closed, CANNOT_VERIFY); nothing is skipped.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Heading, Image, Link, Root, RootContent } from 'mdast';
import remarkFrontmatter from 'remark-frontmatter';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

import { hexOf } from '../shared/canonical.js';
import type { SourceSite } from '../sources/snapshots.js';
import { snapshotReadError } from '../sources/snapshot-records.js';
import { type SnapshotId, type SnapshotManifest, readManifest, snapshotFilesDir } from '../sources/snapshots.js';
import { imageReferences } from '../sources/plugin-helpers.js';
import type { FreshnessProof, ListProof } from './store.js';

export class BindingMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BindingMismatch';
  }
}

export class BindingUnmappable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BindingUnmappable';
  }
}

/** One snapshot of the connection's source, as read for binding. */
export interface SnapshotView {
  snapshot: string;
  manifest: SnapshotManifest;
  filesDir: string;
  /** The path prefix of a language (the connector's `pathPrefix` rule: first language '', others their langcode unless set). */
  prefix(lang: string): string;
}

export async function loadSnapshotView(site: Pick<SourceSite, 'stateDir' | 'sources'>, sourceId: string, snapshot: string): Promise<SnapshotView> {
  const manifest = await readManifest(site, sourceId, snapshot as SnapshotId);
  const source = site.sources.find((s) => s.id === sourceId);
  const languages = Array.isArray(source?.settings?.languages) ? (source.settings.languages as unknown[]) : [];
  return {
    snapshot,
    manifest,
    filesDir: snapshotFilesDir(site, sourceId, snapshot as SnapshotId),
    prefix(lang) {
      const index = languages.findIndex((l) => l !== null && typeof l === 'object' && (l as { langcode?: unknown }).langcode === lang);
      if (index < 0) return '';
      const configured = (languages[index] as { pathPrefix?: unknown }).pathPrefix;
      const p = typeof configured === 'string' ? configured : index === 0 ? '' : lang;
      return p ? `/${p}` : '';
    },
  };
}

const parser = unified().use(remarkParse).use(remarkFrontmatter, ['yaml']);

function walk(node: Root | RootContent, visit: (n: RootContent) => void): void {
  if ('children' in node) for (const child of node.children as RootContent[]) {
    visit(child);
    walk(child, visit);
  }
}

const textOf = (node: RootContent): string => ('value' in node && typeof node.value === 'string' ? node.value : 'children' in node ? (node.children as RootContent[]).map(textOf).join('') : '');
const cleanPath = (url: string): string => (url.split('#', 1)[0] ?? '').replace(/\/+$/, '') || '/';

async function documentOf(view: SnapshotView, document: string): Promise<{ bytes: Buffer; tree: Root }> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path.join(view.filesDir, ...document.split('/')));
  } catch (cause) {
    const error = await snapshotReadError(path.dirname(view.filesDir), view.manifest.source, cause);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new BindingUnmappable(`the stored document ${document} of snapshot ${view.snapshot} cannot be read`);
  }
  return { bytes, tree: parser.parse(bytes.toString('utf8')) };
}

// sha256 hex of the stored bytes of one image reference of a document.
function storedSha(view: SnapshotView, document: string, reference: string): string {
  const resolved = imageReferences(new TextEncoder().encode(`![](${reference})`), document)[0];
  const digest = resolved ? view.manifest.files[resolved.path] : undefined;
  if (!digest) throw new BindingUnmappable(`the image ${reference} of ${document} has no stored bytes in snapshot ${view.snapshot}`);
  return hexOf(digest);
}

const vidOf = (revision: string | null, what: string): number => {
  const match = revision ? /^n(\d+)\./.exec(revision) : null;
  if (!match) throw new BindingUnmappable(`the connector recorded no node revision for ${what} (item revision ${JSON.stringify(revision)})`);
  return Number(match[1]);
};

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * The media fingerprint the connector records as `observed.media` (contract §3 v2): the sorted,
 * de-duplicated lines `<file uuid> <sha256 hex of the raw alt, or "-" for null>`, joined by "\n",
 * hashed. Over the lead image, every embedded media item (its own alt, not a body override: the
 * body is bound by body_sha256) and every embedded file (alt null).
 */
export function mediaFingerprint(media: ReadonlyArray<{ file_uuid: string; alt_raw: string | null }>): string {
  return sha256Hex([...new Set(media.map((m) => `${m.file_uuid} ${m.alt_raw === null ? '-' : sha256Hex(m.alt_raw)}`))].sort().join('\n'));
}

/** The list fingerprint the connector records as `observed.members`: every member's raw values, in list order. */
export function listFingerprint(members: ReadonlyArray<{ uuid: string; changed: number | string; title_sha256: string; body_sha256: string | null; body_format: string | null; lead_file_uuid: string | null; lead_alt_raw: string | null }>): string {
  return sha256Hex(JSON.stringify(members.map((m) => [m.uuid, String(m.changed), m.title_sha256, m.body_sha256, m.body_format, m.lead_file_uuid, m.lead_alt_raw === null ? null : sha256Hex(m.lead_alt_raw)])));
}

/**
 * The connector's `observed.files`: JSON `[[role, file uuid, name], …]`, one entry per distinct image
 * reference of the document, in document order (first occurrence), `name` exactly as written in the
 * Markdown. It binds each stored file (name → bytes) to the Drupal file and its role.
 */
function filesOf(observed: Record<string, string | null>, what: string): Array<{ role: string; uuid: string; name: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(observed.files ?? 'null');
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed)) throw new BindingUnmappable(`the connector recorded no file list for ${what} in the snapshot (update the Foliwake Drupal connector)`);
  return parsed.map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 3 || !entry.every((x) => typeof x === 'string')) throw new BindingUnmappable(`the connector's file list for ${what} is malformed`);
    return { role: entry[0] as string, uuid: entry[1] as string, name: entry[2] as string };
  });
}

// The connector's record of what it read for an item (PageResult `observed`, v "2").
function observedOf(item: SnapshotManifest['items'][number], what: string): Record<string, string | null> {
  const observed = item.observed;
  if (!observed || observed.v !== '2') throw new BindingUnmappable(`the connector recorded no raw-value hashes for ${what} in the snapshot (update the Foliwake Drupal connector)`);
  return observed;
}

/** §1: an article proof against the snapshot. */
export async function bindArticle(view: SnapshotView, proof: FreshnessProof): Promise<void> {
  const what = `node ${proof.uuid} (${proof.langcode})`;
  const inputs = proof.inputs;
  if (!inputs) throw new BindingUnmappable(`the freshness proof of ${what} has no structured inputs`);
  const item = view.manifest.items.find((i) => i.native_id === `${proof.uuid}:${proof.langcode}`);
  if (!item) throw new BindingUnmappable(`${what} is not in snapshot ${view.snapshot}`);
  const vid = vidOf(item.revision, what);
  if (vid !== inputs.node.vid) throw new BindingMismatch(`${what}: the snapshot holds revision ${vid}, Drupal reports ${inputs.node.vid}`);
  const prefix = view.prefix(proof.langcode);
  const expected = `${prefix}${inputs.node.alias ?? `/node/${inputs.node.nid}`}`;
  if (item.path !== expected) throw new BindingMismatch(`${what}: the snapshot has page path ${item.path}, Drupal reports ${expected}`);
  const { bytes, tree } = await documentOf(view, item.document);
  // Links: every linked node's current path is linked in the stored document, and every
  // internal link of the document to an article page of the snapshot is a reported link.
  const linked = new Set<string>();
  walk(tree, (n) => {
    if (n.type === 'link' && (n as Link).url.startsWith('/')) linked.add(cleanPath((n as Link).url));
  });
  const reported = new Set<string>();
  for (const link of inputs.links) {
    const target = link.alias ?? (link.nid !== null ? `/node/${link.nid}` : null);
    if (target === null) throw new BindingUnmappable(`${what}: the link to node ${link.uuid} has neither an alias nor a nid`);
    const full = `${prefix}${target}`;
    reported.add(full);
    if (!linked.has(full)) throw new BindingMismatch(`${what}: the stored page does not link ${full} (Drupal reports that link to node ${link.uuid})`);
  }
  const articlePaths = new Set(view.manifest.items.filter((i) => !i.native_id.startsWith('list:')).map((i) => i.path));
  for (const l of linked) {
    if (articlePaths.has(l) && !reported.has(l)) throw new BindingMismatch(`${what}: the stored page links ${l}, which Drupal does not report as a link of this revision`);
  }
  // Raw values (v2): a save WITHOUT a new revision keeps the vid, so title, body, format, alt text and
  // the file entity are bound to what the connector read, by hash.
  if (inputs.v !== 2) throw new BindingUnmappable(`the freshness proof of ${what} has no raw-value hashes (inputs.v 2; update the Foliwake Drupal module)`);
  const observed = observedOf(item, what);
  // Media, file by file: every image the stored document uses (in document order) is mapped, through
  // the connector's record of which file it wrote under which name (observed.files), to its file UUID
  // and role; the bytes stored under that name must be the bytes Drupal reports NOW for that same
  // file. Comparing sets of hashes would accept two files that exchanged bytes during the read.
  const files = filesOf(observed, what);
  const refs = imageReferences(bytes, item.document);
  if (refs.length !== files.length || refs.some((ref, i) => ref.reference !== files[i]!.name)) {
    throw new BindingUnmappable(`${what}: the connector's file record (${files.length} file(s)) does not match the images of the stored document (${refs.length})`);
  }
  const storedByFile = new Map<string, string>();
  for (const [i, ref] of refs.entries()) {
    const file = files[i]!;
    const sha = storedSha(view, item.document, ref.reference);
    const known = storedByFile.get(file.uuid);
    if (known !== undefined && known !== sha) throw new BindingUnmappable(`${what}: file ${file.uuid} is stored under two names with different bytes`);
    storedByFile.set(file.uuid, sha);
  }
  const currentByFile = new Map<string, string>();
  for (const m of inputs.media) {
    const uuid = m.file_uuid as string;
    const known = currentByFile.get(uuid);
    if (known !== undefined && known !== m.sha256) throw new BindingMismatch(`${what}: Drupal reports two different byte hashes for file ${uuid}`);
    currentByFile.set(uuid, m.sha256);
  }
  for (const [uuid, sha] of storedByFile) {
    const now = currentByFile.get(uuid);
    if (now === undefined) throw new BindingMismatch(`${what}: the snapshot uses file ${uuid}, which Drupal does not report for this revision`);
    if (now !== sha) throw new BindingMismatch(`${what}: file ${uuid} holds other bytes in the snapshot (sha256 ${sha.slice(0, 12)}…) than in Drupal now (${now.slice(0, 12)}…)`);
  }
  for (const uuid of currentByFile.keys()) if (!storedByFile.has(uuid)) throw new BindingMismatch(`${what}: Drupal reports file ${uuid}, which the snapshot does not use`);
  for (const file of files) {
    if (!inputs.media.some((m) => m.file_uuid === file.uuid && m.role === file.role)) throw new BindingMismatch(`${what}: file ${file.uuid} is used as ${file.role} in the snapshot, not in Drupal now`);
  }
  const node = inputs.node;
  if (observed.changed !== String(node.changed)) throw new BindingMismatch(`${what}: it was saved again (changed ${String(node.changed)}; the sync read the version changed ${observed.changed ?? 'unknown'})`);
  if (observed.title_sha256 !== node.title_sha256) throw new BindingMismatch(`${what}: the synced title is not the title Drupal reports now`);
  if (observed.body_sha256 !== node.body_sha256) throw new BindingMismatch(`${what}: the synced body is not the body Drupal reports now`);
  if (observed.body_format !== node.body_format) throw new BindingMismatch(`${what}: the synced body text format is not the format Drupal reports now`);
  const fingerprint = mediaFingerprint(inputs.media.map((m) => ({ file_uuid: m.file_uuid as string, alt_raw: m.alt_raw ?? null })));
  if (observed.media !== fingerprint) throw new BindingMismatch(`${what}: the synced media (file or alt text) is not what Drupal reports now`);
}

/** §10: a list proof against the snapshot's list page of that language. */
export async function bindList(view: SnapshotView, proof: ListProof): Promise<void> {
  const what = `the ${proof.langcode} article list`;
  const item = view.manifest.items.find((i) => i.native_id === `list:${proof.langcode}`);
  if (!item) throw new BindingUnmappable(`${what} is not in snapshot ${view.snapshot}`);
  const { tree } = await documentOf(view, item.document);
  const entries: Array<{ title: string; path: string; image: string | null }> = [];
  for (const node of tree.children) {
    if (node.type === 'heading' && (node as Heading).depth === 2) {
      const link = (node as Heading).children.find((c) => c.type === 'link') as Link | undefined;
      if (!link) throw new BindingUnmappable(`${what}: an entry of the stored list page has no link`);
      entries.push({ title: textOf(link as unknown as RootContent), path: cleanPath(link.url), image: null });
      continue;
    }
    const last = entries.at(-1);
    if (last && last.image === null && node.type === 'paragraph') {
      const image = node.children.find((c) => c.type === 'image') as Image | undefined;
      if (image) last.image = image.url;
    }
  }
  const prefix = view.prefix(proof.langcode);
  if (entries.length !== proof.members.length) throw new BindingMismatch(`${what}: the snapshot lists ${entries.length} article(s), Drupal reports ${proof.members.length}`);
  for (const [i, member] of proof.members.entries()) {
    const entry = entries[i];
    const target = member.alias ?? (member.nid !== null ? `/node/${member.nid}` : null);
    if (target === null) throw new BindingUnmappable(`${what}: member ${member.uuid} has neither an alias nor a nid`);
    if (entry.path !== `${prefix}${target}`) throw new BindingMismatch(`${what}: entry ${i + 1} is ${entry.path} in the snapshot, Drupal reports ${prefix}${target}`);
    if (entry.title !== member.title) throw new BindingMismatch(`${what}: entry ${i + 1} has another title in the snapshot`);
    const stored = entry.image === null ? null : storedSha(view, item.document, entry.image);
    if (stored !== member.lead_media_sha256) throw new BindingMismatch(`${what}: the lead image of entry ${i + 1} has other bytes in the snapshot`);
    const article = view.manifest.items.find((x) => x.native_id === `${member.uuid}:${proof.langcode}`);
    if (!article) throw new BindingUnmappable(`${what}: member ${member.uuid} has no article item in snapshot ${view.snapshot}`);
    const vid = vidOf(article.revision, `node ${member.uuid}`);
    if (vid !== member.vid) throw new BindingMismatch(`${what}: member ${member.uuid} is revision ${vid} in the snapshot, Drupal reports ${member.vid}`);
  }
  // Raw values (v2): titles, summaries (bodies), lead images and alt texts as the connector read them.
  if (proof.v !== 2) throw new BindingUnmappable(`the ${what} proof has no raw-value hashes (v 2; update the Foliwake Drupal module)`);
  const observed = observedOf(item, what);
  const fingerprint = listFingerprint(
    proof.members.map((m) => ({ uuid: m.uuid, changed: m.changed as number, title_sha256: m.title_sha256 as string, body_sha256: m.body_sha256 ?? null, body_format: m.body_format ?? null, lead_file_uuid: m.lead_file_uuid ?? null, lead_alt_raw: m.lead_alt_raw ?? null })),
  );
  if (observed.members !== fingerprint) throw new BindingMismatch(`${what}: a member's title, summary, lead image or alt text in the snapshot is not what Drupal reports now`);
}
