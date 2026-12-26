// The sources of the storage graph. A source describes only: it expands a node into the nodes and edges its records
// name, one emission at a time, and says which targets an entry references for the retention scan. The builder
// (graph-build.ts) owns identity, merging, visits, budgets, presence and retention, so a new kind of storage joins by
// adding a source to the list.
import { bindingsOf } from '../bindings/records.js';
import type { Channel, ContentEntry } from '../publish/records.js';
import type { BoundVersion } from './bound-versions.js';
import { type EntryObject, type EntryPart, boundRecords, isDigest, publicObjects } from './entry-objects.js';
import { renderingOf } from './entry-rendering.js';
import {
  type EdgeKind,
  type GraphNode,
  type NodeKind,
  type ObjectRole,
  type ProblemCode,
  entryId,
  graphEdge,
  graphNode,
  itemNodeId,
  objectId,
  objectNode,
} from './graph-model.js';
import { runSteps } from './meter.js';
import type { ReleaseContent } from './release-content.js';
import type { GraphSink, TargetSink } from './sink.js';

export interface GraphSource {
  readonly name: string;
  readonly expands: readonly NodeKind[];
  /** Emits what `node` names, and returns when the sink answers false. */
  expand(node: GraphNode, release: ReleaseContent, sink: GraphSink): Promise<void>;
  /** The targets one entry references. */
  referencesOf?(entry: ContentEntry, channel: Channel, sink: TargetSink): Promise<void>;
}

const EDGE_OF_ROLE: Readonly<Record<ObjectRole, EdgeKind>> = Object.freeze({
  body: 'body',
  markdown: 'markdown',
  'data-file': 'lists',
  companion: 'lists',
  'reference-image': 'lists',
  'image-copy': 'lists',
  uses: 'uses',
  original: 'original',
});

const COLUMN_OF_ROLE: Readonly<Record<ObjectRole, number>> = Object.freeze({
  body: 1,
  markdown: 1,
  'data-file': 2,
  companion: 2,
  'reference-image': 2,
  'image-copy': 2,
  uses: 3,
  original: 3,
});

const ITEM_COLUMN = 2;

/** Another word about an entry already drawn: the sink merges it into the node. */
const flagged = (node: GraphNode, problem: ProblemCode): GraphNode =>
  graphNode({ id: node.id, kind: 'entry', column: node.column, problems: new Set([problem]) });

async function emitObject(node: GraphNode, object: EntryObject, sink: GraphSink): Promise<boolean> {
  const { role, target, name, companionOf } = object;
  const names = new Set(name === null ? [] : [name]);
  const stored = objectNode(target, COLUMN_OF_ROLE[role], { roles: new Set([role]), names });
  if (!(await sink.node(stored))) return false;
  const roles = EDGE_OF_ROLE[role] === 'lists' ? [role] : [];
  if (!(await sink.edge(graphEdge(node.id, stored.id, EDGE_OF_ROLE[role], roles)))) return false;
  if (companionOf === null) return true;
  return sink.edge(graphEdge(objectId(companionOf), stored.id, 'companion'));
}

/** A bound catalog version and its file. The file hangs on the version, so one that pages share is drawn once. */
async function emitVersion(node: GraphNode, { item, original }: BoundVersion, sink: GraphSink): Promise<boolean> {
  const file = { item, originalKey: original.key };
  const version = graphNode({ id: itemNodeId(item), kind: 'item', column: ITEM_COLUMN, ...file });
  const roles = new Set<ObjectRole>(['original']);
  const stored = objectNode(original, COLUMN_OF_ROLE.original, { roles, expectedSize: item.bytes });
  if (!(await sink.node(version)) || !(await sink.node(stored))) return false;
  if (!(await sink.edge(graphEdge(node.id, version.id, 'binds')))) return false;
  return sink.edge(graphEdge(version.id, stored.id, 'original'));
}

/** What an entry names, drawn; what it names wrongly is a problem of the entry, never a node or a check. */
function emitPart(node: GraphNode, part: EntryPart, sink: GraphSink): Promise<boolean> {
  if (part.kind === 'object') return emitObject(node, part, sink);
  if (part.kind === 'version') return emitVersion(node, part, sink);
  if (part.kind === 'unreadable') return sink.node(flagged(node, 'RECORD_INVALID'));
  if (part.kind === 'inconsistent') return sink.node(flagged(node, 'RECORD_INCONSISTENT'));
  return sink.step();
}

async function emitParts(node: GraphNode, parts: Iterable<EntryPart>, sink: GraphSink): Promise<boolean> {
  for (const part of parts) if (!(await emitPart(node, part, sink))) return false;
  return true;
}

function referencePart(part: EntryPart, sink: TargetSink): Promise<boolean> {
  if (part.kind === 'object') return sink.target(part.target);
  if (part.kind === 'version') return sink.target(part.original);
  return part.kind === 'unreadable' ? sink.unreadable() : sink.step();
}

async function reference(parts: Iterable<EntryPart>, sink: TargetSink): Promise<void> {
  for (const part of parts) if (!(await referencePart(part, sink))) return;
}

/** What is compared between two releases of a page; null: part of it cannot be compared. */
function factsOf(entry: ContentEntry, rendering: string | null): Record<string, string> | null {
  if (rendering === null) return null;
  const facts: Record<string, string> = { rendering, source: entry.source_digest };
  if (isDigest(entry.markdown)) facts.markdown = entry.markdown;
  const uses = bindingsOf(entry.metadata).assets?.uses;
  if (isDigest(uses)) facts.assets = uses;
  return facts;
}

async function expandPage(node: GraphNode, release: ReleaseContent, sink: GraphSink): Promise<void> {
  const entry = node.entry!;
  const record = graphNode({ id: entryId(entry.page_id), kind: 'entry', column: 1, entry });
  if (!(await sink.node(record))) return;
  if (!(await sink.edge(graphEdge(node.id, record.id, 'record')))) return;
  const digest = await runSteps(sink, digestStep(entry, release));
  if (digest === null) return;
  const facts = factsOf(entry, digest.rendering);
  if (facts === null) await sink.node(flagged(record, 'RECORD_INVALID'));
  else record.facts = facts;
}

/** The rendering digest, told apart from work that was stopped. */
function* digestStep(entry: ContentEntry, release: ReleaseContent): Generator<void, { rendering: string | null }> {
  return { rendering: yield* renderingOf(entry, release.htmlContract) };
}

async function expandEntry(node: GraphNode, release: ReleaseContent, sink: GraphSink): Promise<void> {
  const stored = release.recordNode();
  if (!(await sink.node(stored))) return;
  if (!(await sink.edge(graphEdge(node.id, stored.id, 'in-record')))) return;
  await emitParts(node, publicObjects(node.entry!, release.channel), sink);
}

/** page → its record → the content release that holds it, its body, its preview Markdown and its stored media. */
export const releaseSource: GraphSource = {
  name: 'release',
  expands: ['page', 'entry'],
  expand: (node, release, sink) => (node.kind === 'page' ? expandPage : expandEntry)(node, release, sink),
  referencesOf: (entry, channel, sink) => reference(publicObjects(entry, channel), sink),
};

/** page record → the private uses records of its bindings, and the catalog versions it is bound to → their files. */
export const bindingsSource: GraphSource = {
  name: 'bindings',
  expands: ['entry'],
  expand: async (node, { channel }, sink) => void (await emitParts(node, boundRecords(node.entry!, channel), sink)),
  referencesOf: (entry, channel, sink) => reference(boundRecords(entry, channel), sink),
};

export const GRAPH_SOURCES: readonly GraphSource[] = Object.freeze([releaseSource, bindingsSource]);
