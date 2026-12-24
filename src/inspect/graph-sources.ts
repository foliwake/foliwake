// The sources of the storage graph. A source describes only: it expands a node into the nodes and edges its records
// name, one emission at a time, and says which targets an entry references for the retention scan. The builder
// (graph-build.ts) owns identity, merging, visits, budgets, presence and retention, so a new kind of storage joins by
// adding a source to the list.
import type { Channel, ContentEntry } from '../publish/records.js';
import { type EntryObject, boundRecords, fileFacts, publicObjects } from './entry-objects.js';
import {
  type EdgeKind,
  type GraphNode,
  type NodeKind,
  type ObjectRole,
  entryId,
  graphEdge,
  graphNode,
  objectId,
  objectNode,
} from './graph-model.js';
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
});

const COLUMN_OF_ROLE: Readonly<Record<ObjectRole, number>> = Object.freeze({
  body: 1,
  markdown: 1,
  'data-file': 2,
  companion: 2,
  'reference-image': 2,
  'image-copy': 2,
  uses: 3,
});

/** The entry named something no grammar allows: a problem of the entry, never a node or a check. */
function invalidEntry(node: GraphNode): GraphNode {
  return graphNode({ id: node.id, kind: 'entry', column: node.column, problems: new Set(['RECORD_INVALID']) });
}

async function emitObject(node: GraphNode, object: EntryObject, sink: GraphSink): Promise<boolean> {
  const { role, target, name } = object;
  if (target === null) return sink.node(invalidEntry(node));
  const names = new Set(name === null ? [] : [name]);
  const stored = objectNode(target, COLUMN_OF_ROLE[role], { roles: new Set([role]), names });
  if (!(await sink.node(stored))) return false;
  const roles = EDGE_OF_ROLE[role] === 'lists' ? [role] : [];
  if (!(await sink.edge(graphEdge(node.id, stored.id, EDGE_OF_ROLE[role], roles)))) return false;
  return true;
}

async function emitObjects(node: GraphNode, objects: Iterable<EntryObject>, sink: GraphSink): Promise<boolean> {
  for (const object of objects) if (!(await emitObject(node, object, sink))) return false;
  return true;
}

/** Data file → companion, once both are nodes. */
async function emitCompanions(objects: Iterable<EntryObject>, sink: GraphSink): Promise<void> {
  for (const { target, companionOf } of objects) {
    if (target === null || companionOf === null) continue;
    if (!(await sink.edge(graphEdge(objectId(companionOf), objectId(target.key), 'companion')))) return;
  }
}

async function reference(objects: Iterable<EntryObject>, sink: TargetSink): Promise<void> {
  for (const { target } of objects) if (target !== null && !(await sink.target(target))) return;
}

/** A file fact without a listed key, or facts that cannot be read. */
function factProblem(entry: ContentEntry): 'RECORD_INCONSISTENT' | 'RECORD_INVALID' | null {
  const facts = fileFacts(entry);
  if (facts === null) return 'RECORD_INVALID';
  const listed = new Set(entry.media.map((key) => String(key).slice(String(key).lastIndexOf('/') + 1)));
  return [...facts.keys()].every((name) => listed.has(name)) ? null : 'RECORD_INCONSISTENT';
}

async function expandPage(node: GraphNode, release: ReleaseContent, sink: GraphSink): Promise<void> {
  const entry = node.entry;
  if (entry === null) return;
  const problem = factProblem(entry);
  const record = graphNode({
    id: entryId(entry.page_id),
    kind: 'entry',
    column: 1,
    entry,
    facts: release.factsOf(entry),
    problems: new Set(problem === null ? [] : [problem]),
  });
  if (!(await sink.node(record))) return;
  await sink.edge(graphEdge(node.id, record.id, 'record'));
}

async function expandEntry(node: GraphNode, release: ReleaseContent, sink: GraphSink): Promise<void> {
  const stored = release.recordNode();
  if (!(await sink.node(stored))) return;
  if (!(await sink.edge(graphEdge(node.id, stored.id, 'in-record')))) return;
  if (!(await emitObjects(node, publicObjects(node.entry!, release.channel), sink))) return;
  await emitCompanions(publicObjects(node.entry!, release.channel), sink);
}

/** page → its record → the content release that holds it, its body, its preview Markdown and its stored media. */
export const releaseSource: GraphSource = {
  name: 'release',
  expands: ['page', 'entry'],
  expand: (node, release, sink) => (node.kind === 'page' ? expandPage : expandEntry)(node, release, sink),
  referencesOf: (entry, channel, sink) => reference(publicObjects(entry, channel), sink),
};

/** page record → the private uses records of its bindings, for the domains an inspection reads. */
export const bindingsSource: GraphSource = {
  name: 'bindings',
  expands: ['entry'],
  expand: async (node, _release, sink) => void (await emitObjects(node, boundRecords(node.entry!), sink)),
  referencesOf: (entry, _channel, sink) => reference(boundRecords(entry), sink),
};

export const GRAPH_SOURCES: readonly GraphSource[] = Object.freeze([releaseSource, bindingsSource]);
