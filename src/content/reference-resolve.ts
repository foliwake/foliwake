// Inline references of one page (content-components.md §3.7): `` `kind:value` `` and
// `[text](kind:value)` of a declared kind become `reference` nodes before the page's sections
// and blocks are read, so a reference inside a block field (a list item, a heading) renders
// like one in running text. Unknown and invalid values stay visible and are reported.

import type { Definition, InlineCode, Link, LinkReference, Nodes, PhrasingContent, Root } from 'mdast';
import { SKIP, visitParents } from 'unist-util-visit-parents';
import { ALLOWED_LINK_SCHEMES, SHELL_LANG } from '@foliwake/release-formats/constants';
import type { SourcePosition } from '@foliwake/release-formats/yaml';
import type { PageEntities } from '../collections/page-entities.js';
import { suggestName } from './diagnostics.js';
import {
  type EntityResolution,
  entityResolution,
  isEntityCollection,
  type PageEntityUse,
  pageEntityUse,
  resolveEntity,
} from './entity-references.js';
import { PAGE_PROBLEMS, type ProblemText } from './reference-messages.js';
import { sourceOccurrences } from './source-occurrences.js';
import {
  DEFAULT_SET,
  REFERENCE_KIND_PATTERN,
  REFERENCE_LIMITS,
  type ReferenceEntry,
  type ReferenceTable,
  type ReferenceTables,
  referenceImagePath,
  textIn,
} from './references.js';

/**
 * Where the images of reference tables are served from (local: the working folder; publication:
 * the media bus).
 */
export interface ReferenceAssets {
  /** The URL of a release file under references/ (`references/sign/ge/2.3.svg`). */
  url(releasePath: string): string;
}

/** Local compilation (`page check`, `dev`): images are served from the working folder at their release path. */
export const LOCAL_REFERENCE_ASSETS: ReferenceAssets = Object.freeze({
  url: (releasePath: string) => `/${releasePath}`,
});

/** The tables a page is compiled with (those of its compilation code) and where their images are. */
export interface PageReferences {
  tables: ReferenceTables | null;
  assets: ReferenceAssets;
  /** The code that declares the kinds does not exist yet: a link to `kind:value` is a warning, not a bad scheme. */
  undeclared?: true;
  /** The collections of that code, derived for it (structured-content.md §6.0); absent or null: none. */
  entities?: PageEntities | null;
  /**
   * A reviewed publication: page ID → the entities its reviewed entry is bound to, which that page is built from
   * instead of `entities` (structured-content.md §6.7). Absent: every page reads `entities`.
   */
  pinned?: ReadonlyMap<string, PageEntities>;
}

/** A sync before the site's first code release (src/operations/site-content.ts): no kind is known yet. */
export const UNDECLARED_REFERENCES: PageReferences = Object.freeze({
  tables: null,
  assets: LOCAL_REFERENCE_ASSETS,
  undeclared: true,
});

/** Local compilation with the working folder's tables (`page check`, `dev`, `create`). */
export function localReferences(tables: ReferenceTables | null): PageReferences {
  return { tables, assets: LOCAL_REFERENCE_ASSETS };
}

/**
 * What a page that uses references records: the signature of each table it used, and the release
 * images it shows.
 */
export interface PageReferenceUse {
  tables: Record<string, string>;
  /** release paths (`references/…`) of the images the body shows, sorted */
  images: string[];
}

/** A resolved (or unknown) reference, rendered by render.ts. */
export interface ReferenceNode {
  type: 'reference';
  /** `kind:value` as written (also its plain text for block field checks) */
  value: string;
  /** the link text of `[text](kind:value)`; empty for `` `kind:value` `` */
  children: PhrasingContent[];
  data: ReferenceData;
}

export type ReferenceData =
  | { render: 'image'; kind: string; ref: string; src: string; alt: string; width?: number; height?: number }
  | { render: 'term'; kind: string; ref: string; text: string | null; title: string | null; href: string | null }
  | { render: 'unknown'; kind: string; ref: string | null; form: 'code' | 'link' };

/** The `data-ref` value rule (sanitizer): `kind:value` without spaces, a value of at most 64 characters. */
export const DATA_REF_PATTERN = /^[a-z][a-z0-9-]*:\S{1,64}$/;
const INLINE_REFERENCE = /^([a-z][a-z0-9-]*):(\S+)$/;
const LINK_REFERENCE = /^([a-z][a-z0-9-]*):(.*)$/s;

type Report = (code: string, position: SourcePosition, message: string, fix?: string | null) => unknown;

interface PageFacts {
  id?: string | null;
  fields?: Readonly<Record<string, unknown>> | undefined;
  lang: string | null;
}

type ReferenceForm = 'code' | 'link';

/** A reference as the page writes it, before it is resolved. */
interface WrittenReference {
  node: InlineCode | Link | LinkReference;
  kind: string;
  value: string;
  form: ReferenceForm;
  /** inline code inside a link: a term renders without its own link */
  insideLink: boolean;
}

/** What one page's resolution reads and collects. */
interface Resolution {
  tables: ReferenceTables;
  assets: ReferenceAssets;
  page: PageFacts;
  lang: string;
  report: Report;
  /** kind → signature of the table the page used */
  used: Map<string, string>;
  /** release paths of the images the body shows */
  images: Set<string>;
  /** kinds whose missing or unknown set is already reported (once per kind) */
  setProblems: Set<string>;
  /** kinds with a node in the body (their classes and data-ref are allowed) */
  kinds: Set<string>;
  /** the page's references to entities; null when the code has no collections */
  entities: EntityResolution | null;
  occurrences: ReadonlyMap<Nodes, string>; // the id of each entity reference, from source order
}

function positionOf(node: Nodes): SourcePosition {
  return { line: node.position?.start.line ?? 1, column: node.position?.start.column ?? 1 };
}

function plainText(children: readonly PhrasingContent[]): string {
  return children.map(plainTextOf).join('');
}

function plainTextOf(node: PhrasingContent): string {
  if ('value' in node) return String(node.value);
  if ('children' in node) return plainText(node.children as PhrasingContent[]);
  return '';
}

function reportProblem(state: Resolution, code: string, at: SourcePosition, { message, fix }: ProblemText): void {
  state.report(code, at, message, fix);
}

/** What one page's references resolved to. */
export interface ResolvedReferences {
  /** the tables the page used; null when it used none, so pages without references keep their results */
  use: PageReferenceUse | null;
  /** the kinds and collections of the reference nodes now in the tree */
  kinds: string[];
  /** what the page took from collections; null when it took nothing */
  entities: PageEntityUse | null;
}

/** Rewrites the references of `tree` in place and reports their problems. */
export function resolveReferences(
  tree: Root,
  page: PageFacts,
  references: PageReferences | undefined,
  report: Report,
): ResolvedReferences {
  const tables = references?.tables ?? new Map<string, ReferenceTable>();
  // A page in a reviewed publication is built from its pinned entities, any other from the compiling code's.
  const entities = (page.id ? references?.pinned?.get(page.id) : undefined) ?? references?.entities ?? null;
  if (references?.undeclared) return { use: null, kinds: markUndeclared(tree, report), entities: null };
  if (!references || (tables.size === 0 && entities === null)) return { use: null, kinds: [], entities: null };
  const definitions = linkDefinitions(tree);
  const declared = (kind: string) => tables.has(kind) || isEntityCollection(entities, kind);
  // Every reference-shaped node of the source has its place, whatever a code declares: ids depend on the source alone.
  const shaped = (node: Nodes, ancestors: Nodes[]) =>
    isReferenceName(writtenReference(node, ancestors, definitions, isReferenceName)?.kind ?? '');
  const state: Resolution = {
    tables,
    assets: references.assets,
    page,
    lang: page.lang ?? SHELL_LANG,
    report,
    used: new Map(),
    images: new Set(),
    setProblems: new Set(),
    kinds: new Set(),
    entities: entities === null ? null : entityResolution(entities, page),
    occurrences: entities === null ? new Map() : sourceOccurrences(tree, shaped),
  };
  visitParents(tree, (node, ancestors) => {
    const written = writtenReference(node, ancestors, definitions, declared);
    if (written) resolveOne(state, written);
    // A reference resolved to an image renders none of what it holds (reference-html.ts): nothing in it is a use.
    return (node as unknown as Partial<ReferenceNode>).data?.render === 'image' ? SKIP : undefined;
  });
  const taken = state.entities === null ? null : pageEntityUse(state.entities);
  return { use: pageUse(state), kinds: [...state.kinds].sort(), entities: taken };
}

// Definitions of reference-style links (first one wins), so `[text][id]` resolves like `[text](kind:value)`.
function linkDefinitions(tree: Root): Map<string, Definition> {
  const definitions = new Map<string, Definition>();
  visitParents(tree, 'definition', (node) => {
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
  });
  return definitions;
}

/**
 * Whether a node renders an anchor around what it holds: a link, or a link-form reference already resolved to a
 * term with an `href` (visited before its children). A reference inside one shows no `href` of its own.
 */
function isLink(node: Nodes): boolean {
  if (node.type === 'link' || node.type === 'linkReference') return true;
  const resolved = node as unknown as Partial<ReferenceNode>;
  return resolved.type === 'reference' && resolved.data?.render === 'term' && resolved.data.href !== null;
}

/** `` `kind:value` `` (any kind-shaped prefix) or a link to `kind:value` of a declared kind; null otherwise. */
function writtenReference(
  node: Nodes,
  ancestors: readonly Nodes[],
  definitions: ReadonlyMap<string, Definition>,
  declared: (kind: string) => boolean,
): WrittenReference | null {
  if (node.type === 'inlineCode') {
    const match = INLINE_REFERENCE.exec(node.value);
    if (!match) return null;
    return { node, kind: match[1], value: match[2], form: 'code', insideLink: ancestors.some(isLink) };
  }
  if (node.type !== 'link' && node.type !== 'linkReference') return null;
  const url = node.type === 'link' ? node.url : definitions.get(node.identifier)?.url;
  const match = url === undefined ? null : LINK_REFERENCE.exec(url);
  if (!match || !declared(match[1])) return null;
  return { node, kind: match[1], value: match[2], form: 'link', insideLink: false };
}

/** Schemes a page must never link to: an error also before any kind is known (content-components.md §5.1). */
const PROHIBITED_SCHEMES: readonly string[] = ['javascript', 'data', 'vbscript', 'file'];

/** A name some code could declare as a kind or a collection (a link scheme never is one). */
const isReferenceName = (kind: string): boolean =>
  REFERENCE_KIND_PATTERN.test(kind) && !ALLOWED_LINK_SCHEMES.includes(kind);

/** Whether `kind` could be a reference kind of code that does not exist yet. */
const mayBeDeclared = (kind: string): boolean => isReferenceName(kind) && !PROHIBITED_SCHEMES.includes(kind);

/** Links to `kind:value` while no kind is declared yet: shown as unknown references and reported. Their kinds. */
function markUndeclared(tree: Root, report: Report): string[] {
  const definitions = linkDefinitions(tree);
  const kinds = new Set<string>();
  visitParents(tree, (node) => {
    if (node.type !== 'link' && node.type !== 'linkReference') return;
    const url = node.type === 'link' ? node.url : definitions.get(node.identifier)?.url;
    const match = url === undefined ? null : LINK_REFERENCE.exec(url);
    if (!match || !mayBeDeclared(match[1])) return;
    const { message, fix } = PAGE_PROBLEMS.kindUndeclared(match[0]);
    report('REFERENCE_UNKNOWN', positionOf(node), message, fix);
    kinds.add(match[1]);
    const data: ReferenceData = { render: 'unknown', kind: match[1], ref: null, form: 'link' };
    Object.assign(node, { type: 'reference', value: match[0], children: node.children, data });
  });
  return [...kinds].sort();
}

// The written reference becomes a `reference` node with `data`.
function becomeReference(state: Resolution, written: WrittenReference, data: ReferenceData): void {
  const { node, kind, value, form } = written;
  const children = form === 'link' ? (node as Link).children : [];
  state.kinds.add(kind);
  const reference = { type: 'reference', value: `${kind}:${value}`, children, data } as const;
  Object.assign(node, reference satisfies Omit<ReferenceNode, 'position'>);
}

// A reference to an entity of a collection (entity-references.ts); its problem is reported at the reference.
function resolveEntityOne(entities: EntityResolution, state: Resolution, written: WrittenReference): void {
  const { node, kind, value, form, insideLink } = written;
  const occ = state.occurrences.get(node)!;
  const outcome = resolveEntity(entities, { collection: kind, key: value, form, insideLink, occ });
  if (outcome.problem !== null) reportProblem(state, outcome.problem.code, positionOf(node), outcome.problem);
  if (outcome.data !== null) becomeReference(state, written, outcome.data);
}

// A value of an undeclared kind stays as written; every other one becomes a `reference` node or is reported.
function resolveOne(state: Resolution, written: WrittenReference): void {
  const { node, kind, value, form } = written;
  const table = state.tables.get(kind);
  if (!table) {
    if (state.entities !== null && isEntityCollection(state.entities.entities, kind)) {
      resolveEntityOne(state.entities, state, written);
    }
    return;
  }
  const at = positionOf(node);
  const ref = `${kind}:${value}`;
  const children = form === 'link' ? (node as Link).children : [];
  const become = (data: ReferenceData): void => becomeReference(state, written, data);
  if (!matchesValueRule(table, value)) {
    const asCode = form === 'code' ? `${kind}: ${value}` : `[…](${kind}:…)`;
    const text = PAGE_PROBLEMS.valueInvalid(table, ref, firstValue(table), asCode);
    reportProblem(state, 'REFERENCE_VALUE_INVALID', at, text);
    if (form === 'link') become({ render: 'unknown', kind, ref: null, form });
    return;
  }
  const set = selectedSet(state, table, at);
  if (!set) return;
  state.used.set(kind, table.signature);
  const entry = set.get(value);
  if (!entry) {
    const suggestion = suggestName(value, set.keys());
    const text = PAGE_PROBLEMS.valueUnknown(table, ref, setNameOf(state.page, table), value, suggestion);
    reportProblem(state, 'REFERENCE_UNKNOWN', at, text);
    become({ render: 'unknown', kind, ref, form });
    return;
  }
  if (table.render === 'image') become(imageData(state, entry, written, ref, children));
  else become(termData(state, entry, written, ref));
}

function matchesValueRule(table: ReferenceTable, value: string): boolean {
  return value.length <= REFERENCE_LIMITS.valueLength && table.pattern.test(value);
}

/** The set name the page selects: DEFAULT_SET without `by`, else the page field (any value, maybe none). */
function setNameOf(page: PageFacts, table: ReferenceTable): unknown {
  return table.by === null ? DEFAULT_SET : page.fields?.[table.by];
}

// The set of `table` this page selects; null (reported once per kind) when it selects none.
function selectedSet(
  state: Resolution,
  table: ReferenceTable,
  at: SourcePosition,
): ReadonlyMap<string, ReferenceEntry> | null {
  const name = setNameOf(state.page, table);
  const knownSets = [...table.sets.keys()].sort();
  if (typeof name === 'string' && table.sets.has(name)) return table.sets.get(name) ?? null;
  if (state.setProblems.has(table.kind)) return null;
  state.setProblems.add(table.kind);
  if (typeof name !== 'string') {
    reportProblem(state, 'REFERENCE_SET_MISSING', at, PAGE_PROBLEMS.setMissing(table, knownSets));
  } else {
    reportProblem(state, 'REFERENCE_SET_UNKNOWN', at, PAGE_PROBLEMS.setUnknown(table, name, knownSets));
  }
  return null;
}

// The alt text of a linked image is its link text; of `` `kind:value` `` the entry's name, else the value.
function imageData(
  state: Resolution,
  entry: ReferenceEntry,
  { kind, value, form }: WrittenReference,
  ref: string,
  children: PhrasingContent[],
): ReferenceData {
  const image = entry.image ?? '';
  const release = referenceImagePath(image);
  if (release !== null) state.images.add(release);
  const alt = form === 'link' ? plainText(children) : (textIn(entry.name, state.lang) ?? value);
  const src = release === null ? image : state.assets.url(release);
  const width = entry.width ? { width: entry.width } : {};
  const height = entry.height ? { height: entry.height } : {};
  return { render: 'image', kind, ref, src, alt, ...width, ...height };
}

// A linked term keeps its link text; a term inside a link renders without its own href.
function termData(
  state: Resolution,
  entry: ReferenceEntry,
  { kind, value, form, insideLink }: WrittenReference,
  ref: string,
): ReferenceData {
  const text = form === 'link' ? null : (textIn(entry.label, state.lang) ?? value);
  const title = textIn(entry.title, state.lang);
  const href = insideLink ? null : (entry.href ?? null);
  return { render: 'term', kind, ref, text, title, href };
}

function pageUse(state: Resolution): PageReferenceUse | null {
  if (state.used.size === 0) return null;
  const tables = Object.fromEntries([...state.used].sort(([a], [b]) => (a < b ? -1 : 1)));
  return { tables, images: [...state.images].sort() };
}

function firstValue(table: ReferenceTable): string | null {
  for (const set of table.sets.values()) for (const value of set.keys()) return value;
  return null;
}
