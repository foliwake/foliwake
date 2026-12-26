// What the sync does with the document path a plugin reports at discovery (ItemDescriptor.path,
// content-source-plugins.md §5 "Page identity without `id`"), before any page is read:
// - the path is checked for credential values (a job failure, as for any listed value) and like a
//   readPage `document` (a path that fails decides nothing: the item is read as without one);
// - the source's path mappings are applied to it: an item an `ignore` rule matches is dropped here,
//   never read, never bound (so it needs nothing its plugin would require of a page);
// - it gives the readable head of a namespaced page ID: the page path the first matching rule gives,
//   else the document path without `.md`. The hash stays over [source, native ID], so the head never
//   decides identity, and an existing binding is never recomputed.
// An item without `path` is unchanged: read, mapped after the read, its head from the native ID.
import type { SourceConfig } from './config.js';
import type { BindRequest } from './identity.js';
import { JobFailure } from './job-errors.js';
import { compileRules, mapDocument, ruleFieldNames, type CompiledRule } from './mappings.js';
import { checkDocumentPath } from './materialized.js';
import type { ItemDescriptor } from './plugin-api.js';

export interface ListedItems {
  /** The items to bind and read (an ignored one left out), in the listed order. */
  items: ItemDescriptor[];
  /** One identity request per kept item. */
  requests: BindRequest[];
  /** Native IDs of the items an `ignore` rule dropped. */
  ignored: Set<string>;
}

/** The head of the namespaced page ID of a document: its mapped page path, else the path without `.md`. */
function headOf(rules: readonly CompiledRule[], document: string, sourceId: string, fields: readonly string[]): string {
  const mapping = rules.length > 0 ? mapDocument(rules, document, sourceId, fields) : null;
  if (mapping?.kind === 'page' && mapping.values.path !== undefined) return mapping.values.path;
  return document.replace(/\.md$/, '');
}

/** Whether the path mappings leave a document out; a path that cannot be a document decides nothing. */
export function ignoresPath(rules: readonly CompiledRule[], sourceId: string): (document: string) => boolean {
  const fields = ruleFieldNames(rules);
  return (document) =>
    rules.length > 0 &&
    checkDocumentPath(document) === null &&
    mapDocument(rules, document, sourceId, fields).kind === 'ignore';
}

/** SessionContext `ignoresPath` of a source; absent without mappings. */
export function sourceIgnores({ id, mappings }: Pick<SourceConfig, 'id' | 'mappings'>) {
  return mappings && ignoresPath(compileRules(mappings), id);
}

/**
 * The listed items of a source after their discovery paths are applied (see the top of this module).
 * `rules`: the source's compiled path mappings ([] for none). A path with a credential value fails the
 * job (SOURCE_INVALID_OUTPUT), like any listed value that carries one.
 */
export function screenListed(
  listed: readonly ItemDescriptor[],
  sourceId: string,
  rules: readonly CompiledRule[],
  leaks: (text: string) => boolean,
): ListedItems {
  const fields = ruleFieldNames(rules);
  const ignored = ignoresPath(rules, sourceId);
  const out: ListedItems = { items: [], requests: [], ignored: new Set() };
  for (const item of listed) {
    if (item.path !== undefined && leaks(item.path)) throw new JobFailure('SOURCE_INVALID_OUTPUT', 'a listed item contains a credential value');
    // A path that cannot be a document decides nothing: the item is kept without it (read, its page reports its `document`).
    if (item.path === undefined || checkDocumentPath(item.path) !== null) {
      const { path: _unusable, ...rest } = item;
      out.items.push(rest);
      out.requests.push({ source: sourceId, nativeId: item.nativeId });
      continue;
    }
    if (ignored(item.path)) {
      out.ignored.add(item.nativeId);
      continue;
    }
    out.items.push(item);
    out.requests.push({ source: sourceId, nativeId: item.nativeId, head: headOf(rules, item.path, sourceId, fields) });
  }
  return out;
}

/** The readPage `document` of an item listed with a path must be that path (an ignore decision was made on it). */
export function listedPathProblem(item: ItemDescriptor, document: string): string | null {
  if (item.path === undefined || item.path === document) return null;
  return `the page was listed with the document path ${JSON.stringify(item.path)} but read as ${JSON.stringify(document)}`;
}
