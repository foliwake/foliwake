import type { CollectionSite } from '@foliwake/tabular-core';

import { SourceError } from '../sources/config.js';
import type { PageMapper } from '../content/page-mapping.js';
import { collectionSiteOf, workingTreeCollectionFiles } from './site-code.js';

export type DocumentRoots = ReadonlyMap<string, readonly string[]>;

export function documentRoots(site: CollectionSite | null): DocumentRoots {
  const roots = new Map<string, string[]>();
  for (const collection of site?.collections.values() ?? []) {
    const { source, path, documents } = collection.from;
    if (!documents) continue;
    const paths = roots.get(source) ?? [];
    paths.push(path);
    roots.set(source, paths);
  }
  return roots;
}

export async function workingDocumentRoots(
  codeRoot: string,
  sources?: readonly { id: string }[],
): Promise<DocumentRoots> {
  const roots = documentRoots(collectionSiteOf(await workingTreeCollectionFiles(codeRoot)));
  for (const source of roots.keys()) {
    if (sources && !sources.some(({ id }) => id === source)) {
      throw new SourceError('SOURCE_CONFIG_INVALID', `document collection source "${source}" is unknown`);
    }
  }
  return roots;
}

/** One source has bare paths. In a combined folder each path begins with its source ID. */
export function documentRootsBelow(roots: DocumentRoots, sourceRoots: readonly string[] | null): string[] {
  if (sourceRoots === null) return [...roots.values()].flat();
  return sourceRoots.flatMap((source) => (roots.get(source) ?? []).map((root) => `${source}/${root}`));
}

/** The roots are matched case-insensitively for exclusion and exactly for document reads. */
export function documentRootOf(roots: readonly string[]): (path: string) => string | null {
  const folded = roots.map((root) => [root, root.toLowerCase()] as const);
  return (path) => {
    const candidate = path.toLowerCase();
    return folded.find(([, root]) => candidate === root || candidate.startsWith(`${root}/`))?.[0] ?? null;
  };
}

/** The entire occupied root is private, regardless of a file's contents or any other page mapping. */
export function reserveDocumentPages(mapper: PageMapper | null, roots: readonly string[]): PageMapper | null {
  if (!roots.length) return mapper;
  const reserved = documentRootOf(roots);
  return (path) => {
    if (reserved(path)) {
      return { kind: 'ignore', rule: 'document collection root' };
    }
    return mapper?.(path) ?? null;
  };
}

/** Reserves the document subtrees as they are laid out in a combined content root. */
export function reservePlacedDocumentPages(
  mapper: PageMapper | null,
  roots: DocumentRoots | undefined,
  sources: readonly { id: string }[],
): PageMapper | null {
  return reserveDocumentPages(
    mapper,
    documentRootsBelow(
      roots ?? new Map(),
      sources.map(({ id }) => id),
    ),
  );
}

/** A snapshot older than a newly reserved root must be synced before any of its files are mounted. */
export function checkSnapshotDocumentRoots(
  source: string,
  files: Readonly<Record<string, unknown>>,
  roots: readonly string[],
): void {
  if (!roots.length) return;
  const privateRoot = documentRootOf(roots);
  if (Object.keys(files).some(privateRoot)) {
    throw new SourceError(
      'SOURCE_NOT_SYNCED',
      `source "${source}" has page files within a document collection root; sync it before opening the snapshot`,
    );
  }
}
