// The published articles of a language, read page by page from the JSON:API collection (with their
// media and files included), newest first for the list page, and the list page's revision: it covers
// every member and the list settings.
import { createHash } from 'node:crypto';

import type { OperationContext } from 'foliwake/plugin-api';

import { document } from './documents.js';
import { SourceFailure, checkOperation, isRecord } from './http.js';
import { includedOf, memberOf, type Member } from './members.js';
import type { Language } from './settings.js';
import { NORMALIZATION_VERSION, apiBase, listPathOf, type Site } from './site.js';

export type ListPage = { members: Member[]; more: boolean; count: number };

const PAGE_SIZE = 50;
/** The JSON:API `include` of an article: its image media item and that item's file. */
export const INCLUDE = 'field_media_image,field_media_image.field_media_image';

/** The query of one listing page. */
const listQuery = (offset: number): URLSearchParams =>
  new URLSearchParams({
    'filter[status]': '1',
    include: INCLUDE,
    sort: 'drupal_internal__nid',
    'page[offset]': String(offset),
    'page[limit]': String(PAGE_SIZE),
  });

/** Whether a collection document links a next page. */
const hasNext = (doc: Record<string, any>): boolean =>
  isRecord(doc.links) && isRecord(doc.links.next) && typeof doc.links.next.href === 'string';

/** One page of a language's published article listing. */
export async function listPage(site: Site, op: OperationContext, lang: Language, offset: number): Promise<ListPage> {
  const url = `${apiBase(site, lang)}/node/article?${listQuery(offset)}`;
  const doc = await document(site, op, url, `the ${lang.langcode} article list`);
  if (!Array.isArray(doc.data)) {
    const message = `the ${lang.langcode} article list is not a JSON:API collection`;
    throw new SourceFailure('SOURCE_UNAVAILABLE', message, { retryable: false });
  }
  const included = includedOf(doc);
  const members: Member[] = [];
  for (const node of doc.data) {
    const member = memberOf(node, included, lang);
    if (member) members.push(member);
  }
  const more = hasNext(doc);
  if (more && doc.data.length === 0) {
    const message = `the ${lang.langcode} article list announces a next page after an empty one`;
    throw new SourceFailure('SOURCE_UNAVAILABLE', message, { retryable: true });
  }
  return { members, more, count: doc.data.length };
}

/** Every published member of a language (a fresh, complete listing). */
export async function listAll(site: Site, op: OperationContext, lang: Language): Promise<Member[]> {
  const all: Member[] = [];
  for (let offset = 0; ;) {
    checkOperation(op);
    const page = await listPage(site, op, lang, offset);
    all.push(...page.members);
    if (all.length > op.limits.maxItems) {
      const message = `more than ${op.limits.maxItems} ${lang.langcode} articles`;
      throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', message, { retryable: false });
    }
    if (!page.more) return all;
    offset += page.count;
  }
}

/** Newest first (created, then nid). */
export const newestFirst = (members: Member[]): Member[] =>
  [...members].sort((a, b) => (a.created === b.created ? b.nid - a.nid : a.created < b.created ? 1 : -1));

/** The revision of a language's list page: its members, their order and the list settings. */
export function listRevision(site: Site, lang: Language, members: Member[]): string {
  const entries = newestFirst(members).map((m) => [m.uuid, m.revision, m.alias, m.title, m.created]);
  const hash = createHash('sha256')
    .update(JSON.stringify([NORMALIZATION_VERSION, lang.listTitle, listPathOf(site, lang), lang.pathPrefix, entries]))
    .digest('hex')
    .slice(0, 16);
  return `list.${members.length}.${hash}`;
}
