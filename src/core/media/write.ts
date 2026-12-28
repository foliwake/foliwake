// Changing the catalog. Every change is one request of the journal, committed inside `catalog.write`: the site's lease
// is held from the look at the state to the commit.
//
// A request has two parts. Its changes are a function of what the client sent (a new item's id follows from the request
// id, and a name keeps naming its item), so a retry has the same payload and is answered by the first record of its id.
// Its decision (may the caller, is the item as asked already, is the file a duplicate, is the path free) depends on the
// state: the journal asks for it at the very state the entry would follow, again whenever the journal advanced first.
//
// A request the journal already has, committed or waiting to be, is not decided or checked again. Its answer is the
// item as its entry left it: from the commit that applied it, or replayed at the sequence of its record.
import { createHash } from 'node:crypto';

import type { z } from 'zod';

import {
  type CatalogItem,
  type CatalogState,
  type CatalogWriter,
  type EditSet,
  type ItemChange,
  crockford,
  kindOfExt,
} from '../../catalog/index.js';
import type { Media } from './access.js';
import { answerUnavailable, voidRefusal } from './errors.js';
import {
  duplicateRefusal,
  itemOfRequest,
  occupantOf,
  requireActive,
  requireItem,
  reservedRefusal,
  showsFile,
} from './lookup.js';
import { placingOf } from './placing.js';
import type { Change, StoredFile, addVersionInput, createInput, editInput, moveInput } from './schemas.js';
import { requireStored, versionOfFile } from './stored-file.js';
import { savedViewOf, viewOf } from './view.js';

/** The item a request is about and its changes, the same on every retry. */
interface Payload {
  item: string;
  changes: ItemChange[];
}

/** One change of an item, as its procedure hands it to `run`. */
export interface Work {
  request: string;
  /** The outcome when the request is applied. */
  outcome: 'created' | 'changed';
  /** The file a version of the request names. */
  file?: StoredFile;
  payload(state: CatalogState): Payload;
  /**
   * Whether a new request is taken, by what is not in the catalog: asked once, under the site's lease, before anything
   * of it is written. A request the journal has, committed or waiting to be, is not asked about again.
   */
  admit?(state: CatalogState): Promise<void>;
  /** Judges a new request on the state its entry would follow: returns, throws a refusal, or throws Unchanged. */
  decide(state: CatalogState): void;
}

/** A decision: the item already is as asked, so nothing is written. */
export class Unchanged extends Error {
  constructor(readonly item: CatalogItem) {
    super('unchanged');
    this.name = 'Unchanged';
  }
}

/** A request that is applied: the sequence of its first record, and its item as that entry left it, when known. */
interface Saved {
  item: string;
  seq: number;
  left: CatalogItem | null;
}

/** Whether the journal has the request: committed, or stored and to be committed by the next writer. */
async function isRecorded(writer: CatalogWriter, request: string): Promise<boolean> {
  const { status } = await writer.status(request, null);
  return status !== 'unknown' && status !== 'uninitialized';
}

/** The revision the changes leave their item at: one more than the last of them expects. */
function revisionAfter(changes: readonly ItemChange[]): number {
  const last = changes.at(-1)!;
  return 'expect' in last ? last.expect.rev + 1 : 1;
}

/** Commits the request, or finds it committed, under the site's lease. */
async function save(media: Media, writer: CatalogWriter, work: Work): Promise<Saved> {
  const isNew = !(await isRecorded(writer, work.request));
  const { state } = await writer.read();
  const { item, changes } = work.payload(state);
  const now = itemOfRequest(media, state, item);
  if (isNew && work.file !== undefined) await requireStored(media, work.file);
  if (isNew) await work.admit?.(state);
  const changed: CatalogItem[] = [];
  const applied = (items: CatalogItem[]) => void changed.push(...items);
  const hooks = isNew ? { applied, decide: work.decide } : { applied };
  const answer = await writer.commit({ id: work.request, by: media.grant.principal, changes }, hooks);
  if (answer.result === 'void') throw voidRefusal(answer.reason);
  // A record of an earlier call: when nothing changed the item since, it still is as the entry left it.
  const unchangedSince = now?.rev === revisionAfter(changes) ? now : null;
  return { item, seq: answer.seq, left: changed.find(({ id }) => id === item) ?? unchangedSince };
}

/** The item as the saved entry left it, replayed when later entries changed it. */
async function itemLeft({ catalog }: Media, { item, seq, left }: Saved): Promise<CatalogItem> {
  if (left !== null) return left;
  const found = await catalog.itemAfter(item, seq).catch((error: unknown) => {
    throw answerUnavailable(error);
  });
  if (found === null) throw answerUnavailable(new Error(`entry ${seq} left no item ${item}`));
  return found;
}

/** Runs the request to its answer. */
export async function run(media: Media, work: Work): Promise<Change> {
  const { request, outcome } = work;
  const done = await media.catalog
    .write((writer) => save(media, writer, work))
    .catch((error: unknown) => {
      if (error instanceof Unchanged) return error;
      throw error;
    });
  if (done instanceof Unchanged) {
    return { request, outcome: 'unchanged', item: await viewOf(media, done.item) };
  }
  return { request, outcome, item: await savedViewOf(media, await itemLeft(media, done)) };
}

/** The id of the item a request creates: the same on every retry, and never of another request. */
function itemIdOf({ site }: Media, request: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(['catalog-item/1', site.id, request]))
    .digest();
  return `as_${crockford(digest, 20)}`;
}

/** The edit fields of an input, in the journal's form; null when it names none. */
function editSetOf({ title, alt, tags }: Pick<z.output<typeof editInput>, 'title' | 'alt' | 'tags'>): EditSet | null {
  const set: EditSet = {
    ...(title === undefined ? {} : { title }),
    ...(tags === undefined ? {} : { tags: [...tags].sort() }),
    ...(alt === undefined ? {} : { fields: { alt } }),
  };
  return Object.keys(set).length === 0 ? null : set;
}

export function createItem(media: Media, input: z.output<typeof createInput>): Promise<Change> {
  const { request, path, file, title = path.split('/').at(-1)!, allowDuplicate = false } = input;
  const version = versionOfFile(file);
  const item = itemIdOf(media, request);
  const set = editSetOf({ alt: input.alt, tags: input.tags });
  const create: ItemChange = { op: 'item.create', item, kind: kindOfExt(version.ext)!, path, title, version };
  const edit: ItemChange[] = set === null ? [] : [{ op: 'item.edit', item, expect: { rev: 1 }, set }];
  const decide = (state: CatalogState) => {
    const { outcome, item: met } = placingOf(media, state, path, version);
    if (outcome === 'trashed') throw reservedRefusal(met);
    if (outcome === 'unchanged') throw new Unchanged(met);
    if (outcome === 'duplicate' && !allowDuplicate) throw duplicateRefusal(met);
  };
  const payload = () => ({ item, changes: [create, ...edit] });
  return run(media, { request, outcome: 'created', file, payload, decide });
}

export function addVersion(media: Media, input: z.output<typeof addVersionInput>): Promise<Change> {
  const { request, file, rev } = input;
  const version = versionOfFile(file);
  const target = (state: CatalogState) => requireItem(media, state, input.item, 'write');
  const payload = (state: CatalogState): Payload => {
    const { id } = target(state);
    return { item: id, changes: [{ op: 'version.add', item: id, expect: { rev }, version }] };
  };
  const decide = (state: CatalogState) => {
    const item = requireActive(media, state, input.item);
    if (item.kind !== kindOfExt(version.ext)) throw voidRefusal('kind-differs');
    if (showsFile(item, version)) throw new Unchanged(item);
  };
  return run(media, { request, outcome: 'changed', file, payload, decide });
}

export function editItem(media: Media, input: z.output<typeof editInput>): Promise<Change> {
  const { request, rev } = input;
  const set = editSetOf(input)!;
  const target = (state: CatalogState) => requireItem(media, state, input.item, 'write');
  const payload = (state: CatalogState): Payload => {
    const { id } = target(state);
    return { item: id, changes: [{ op: 'item.edit', item: id, expect: { rev }, set }] };
  };
  return run(media, {
    request,
    outcome: 'changed',
    payload,
    decide: (state) => void requireActive(media, state, input.item),
  });
}

export function moveItem(media: Media, input: z.output<typeof moveInput>): Promise<Change> {
  const { request, rev, to } = input;
  const target = (state: CatalogState) => requireItem(media, state, input.item, 'write');
  const payload = (state: CatalogState): Payload => {
    const { id } = target(state);
    return { item: id, changes: [{ op: 'item.move', item: id, expect: { rev }, to }] };
  };
  // Both places of a move: the item where it is, and the path it goes to. The journal refuses one that is taken.
  const decide = (state: CatalogState) => {
    requireActive(media, state, input.item);
    const there = occupantOf(media, state, to);
    if (there?.state === 'trashed') throw reservedRefusal(there);
  };
  return run(media, { request, outcome: 'changed', payload, decide });
}
