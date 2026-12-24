// Changing the catalog. Every change is one request of the journal, committed inside `catalog.write`: the site's lease
// is held from the look at the state to the commit, so two writers of a server never decide on one state.
//
// The changes of a request are a function of what the client sent (a new item's id follows from the request id), so a
// retry has the same payload and is answered by the first record of its id. A request the journal already knows skips
// the checks of a new one: what it changed must not refuse its own retry.
import { createHash } from 'node:crypto';

import type { z } from 'zod';

import {
  type CatalogItem,
  type CatalogState,
  type EditSet,
  type ItemChange,
  type VersionFacts,
  crockford,
  kindOfExt,
} from '../../catalog/index.js';
import { refusal } from '../errors.js';
import type { Media } from './access.js';
import { voidRefusal } from './errors.js';
import type { Change, addVersionInput, createInput, editInput, moveInput } from './schemas.js';
import { requireStored, versionOfFile } from './stored-file.js';
import { itemAt, requireItem, viewOf } from './view.js';

/** What a request does to the state it finds: the changes to commit, or the item that already is as asked. */
type Plan = { item: string; changes: ItemChange[] } | { unchanged: CatalogItem };

interface Work {
  request: string;
  /** The outcome when the request is applied. */
  outcome: 'created' | 'changed';
  /** The file a version of the request names; checked before the lease is taken. */
  file?: z.output<typeof createInput>['file'];
  /** `isKnown`: the journal has a record of this request, and the plan is only to repeat its payload. */
  plan(state: CatalogState, isKnown: boolean): Plan;
}

const isRequest = (state: CatalogState, id: string): boolean => Object.hasOwn(state.requests, id);

/** Runs the request to its answer: the item as it is after it. */
async function run(media: Media, { request, outcome, file, plan }: Work): Promise<Change> {
  const { state: before } = await media.catalog.read();
  if (file !== undefined && !isRequest(before, request)) await requireStored(media, file);
  const done = await media.catalog.write(async (writer) => {
    const { state } = await writer.read();
    const planned = plan(state, isRequest(state, request));
    if ('unchanged' in planned) return { item: planned.unchanged, outcome: 'unchanged' as const };
    const { item, changes } = planned;
    const answer = await writer.commit({ id: request, by: media.grant.principal, changes });
    if (answer.result === 'void') throw voidRefusal(answer.reason);
    return { item: (await writer.read()).state.items[item]!, outcome };
  });
  return { request, outcome: done.outcome, item: await viewOf(media.store, done.item) };
}

/** The id of the item a request creates: the same on every retry, and never of another request. */
function itemIdOf({ site }: Media, request: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(['catalog-item/1', site.id, request]))
    .digest();
  return `as_${crockford(digest, 20)}`;
}

const isSameFile = (item: CatalogItem, version: VersionFacts): boolean => {
  const current = item.versions.find(({ n }) => n === item.current)!;
  return current.sha256 === version.sha256 && current.ext === version.ext;
};

/** Refuses a file that is the current version of another item, naming that item. */
function refuseDuplicate(state: CatalogState, version: VersionFacts): void {
  const same = Object.values(state.items).filter((item) => isSameFile(item, version));
  if (same.length === 0) return;
  const [first] = same.map((item) => item.path).sort();
  throw refusal('MEDIA_DUPLICATE', 'conflict', `This file is in the catalog already, as "${first}".`);
}

/** The edit fields of an input, in the journal's form; null when it names none. */
function editSetOf({ title, alt, tags }: Pick<z.output<typeof editInput>, 'title' | 'alt' | 'tags'>): EditSet | null {
  const set: EditSet = {
    ...(title === undefined ? {} : { title }),
    ...(tags === undefined ? {} : { tags: [...new Set(tags)].sort() }),
    ...(alt === undefined ? {} : { fields: { alt } }),
  };
  return Object.keys(set).length === 0 ? null : set;
}

export function createItem(media: Media, input: z.output<typeof createInput>): Promise<Change> {
  const { request, path, file, title = path.split('/').at(-1)!, allowDuplicate = false } = input;
  const version = versionOfFile(media, file);
  const item = itemIdOf(media, request);
  const set = editSetOf({ alt: input.alt, tags: input.tags });
  const create: ItemChange = { op: 'item.create', item, kind: kindOfExt(version.ext)!, path, title, version };
  const edit: ItemChange[] = set === null ? [] : [{ op: 'item.edit', item, expect: { rev: 1 }, set }];
  const plan = (state: CatalogState, isKnown: boolean): Plan => {
    const there = isKnown ? null : itemAt(state, path);
    if (there !== null && isSameFile(there, version)) return { unchanged: there };
    if (!isKnown && there === null && !allowDuplicate) refuseDuplicate(state, version);
    return { item, changes: [create, ...edit] };
  };
  return run(media, { request, outcome: 'created', file, plan });
}

export function addVersion(media: Media, input: z.output<typeof addVersionInput>): Promise<Change> {
  const { request, file, rev } = input;
  const version = versionOfFile(media, file);
  const plan = (state: CatalogState, isKnown: boolean): Plan => {
    const item = requireItem(media, state, input.item, 'write');
    if (!isKnown && isSameFile(item, version)) return { unchanged: item };
    return { item: item.id, changes: [{ op: 'version.add', item: item.id, expect: { rev }, version }] };
  };
  return run(media, { request, outcome: 'changed', file, plan });
}

export function editItem(media: Media, input: z.output<typeof editInput>): Promise<Change> {
  const { request, rev } = input;
  const set = editSetOf(input)!;
  const plan = (state: CatalogState): Plan => {
    const { id } = requireItem(media, state, input.item, 'write');
    return { item: id, changes: [{ op: 'item.edit', item: id, expect: { rev }, set }] };
  };
  return run(media, { request, outcome: 'changed', plan });
}

export function moveItem(media: Media, input: z.output<typeof moveInput>): Promise<Change> {
  const { request, rev, to } = input;
  const plan = (state: CatalogState): Plan => {
    const { id } = requireItem(media, state, input.item, 'write');
    return { item: id, changes: [{ op: 'item.move', item: id, expect: { rev }, to }] };
  };
  return run(media, { request, outcome: 'changed', plan });
}
