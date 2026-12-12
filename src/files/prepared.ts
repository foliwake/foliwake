// Companion kinds: files a data-preparation script (outside Foliwake) builds next to a data file (for a GIS or a
// map server).
// A fixed table of kind → extension → content type. The engine never reads their content: it checks the name, the
// extension and the size, and ships the bytes as they are: Foliwake converts no data formats.

export interface PreparedKind {
  readonly kind: string;
  /** The full lowercase suffix of the file name, with the dot (`.shp.zip`). */
  readonly suffix: string;
  /** The extension the stored copy gets (`media/<sha256>.<ext>`). */
  readonly ext: string;
  readonly contentType: string;
}

const KINDS: readonly PreparedKind[] = [
  { kind: 'shapefile-zip', suffix: '.shp.zip', ext: 'zip', contentType: 'application/zip' },
];

/** The kind of that name, or null. */
export function preparedKind(kind: string): PreparedKind | null {
  return KINDS.find((entry) => entry.kind === kind) ?? null;
}

/** Every kind name, for a fix that lists them. */
export function preparedKindNames(): string[] {
  return KINDS.map((entry) => entry.kind);
}

/** The kind whose suffix ends this file name (case-insensitive), or null. */
export function preparedKindOfFile(name: string): PreparedKind | null {
  const lower = name.toLowerCase();
  return KINDS.find((entry) => lower.endsWith(entry.suffix)) ?? null;
}
