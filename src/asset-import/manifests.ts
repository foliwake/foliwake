// The art manifests of a folder (`foliwake-art/1`; format and merge are the git-markdown plugin's): the source's own
// one and, when given, a copy of the shared library. The source's entry wins for each key and variant.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { ImportError, sha256Of } from './plan.js';

export interface ArtEntry {
  drive: string;
  sha256: string | null;
  md5: string | null;
  size: number | null;
  type: string | null;
}

/** key → variant → entry */
export type ArtTable = Map<string, Map<string, ArtEntry>>;

interface ManifestModule {
  DEFAULT_MANIFEST: string;
  parseArtManifest(text: string): { ok: true; table: ArtTable } | { ok: false; message: string };
  mergeArtTables(library: ArtTable, own: ArtTable): ArtTable;
}

export interface Manifests {
  table: ArtTable;
  /** The SHA-256 of the source's own manifest and of the library, null for one that is not there. */
  digests: [string | null, string | null];
}

async function manifestModule(): Promise<ManifestModule> {
  const specifier: string = '@foliwake/git-markdown/art-manifest';
  return (await import(specifier)) as ManifestModule;
}

async function bytesOf(file: string): Promise<Buffer | null> {
  return readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw new ImportError(`${file} cannot be read (${error.code ?? error.message}).`);
  });
}

/** The name of the source's own manifest, from its settings. */
function manifestNameOf(settings: Readonly<Record<string, unknown>>, fallback: string): string {
  const images = settings.driveImages as { manifest?: unknown } | undefined;
  return typeof images?.manifest === 'string' ? images.manifest : fallback;
}

export async function readManifests(
  root: string,
  settings: Readonly<Record<string, unknown>>,
  libraryFile: string | null,
): Promise<Manifests> {
  const module = await manifestModule();
  const tableOf = (file: string, bytes: Buffer): ArtTable => {
    const parsed = module.parseArtManifest(bytes.toString('utf8'));
    if (parsed.ok) return parsed.table;
    throw new ImportError(`${file} is no art manifest: ${parsed.message}.`);
  };
  const ownName = manifestNameOf(settings, module.DEFAULT_MANIFEST);
  const own = await bytesOf(path.join(root, ownName));
  const library = libraryFile === null ? null : await bytesOf(libraryFile);
  if (libraryFile !== null && library === null) throw new ImportError(`${libraryFile} is not there.`);
  if (own === null && library === null) throw new ImportError(`${root} has no art manifest (${ownName}).`);
  const ownTable: ArtTable = own === null ? new Map() : tableOf(ownName, own);
  const libraryTable: ArtTable = library === null ? new Map() : tableOf(libraryFile!, library);
  return {
    table: module.mergeArtTables(libraryTable, ownTable),
    digests: [own && sha256Of(own), library && sha256Of(library)],
  };
}
