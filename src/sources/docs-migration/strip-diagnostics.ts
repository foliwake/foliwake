// What `drive strip-ids --apply` writes when Google changes a Drive check copy otherwise than the local model
// (docs-requests.ts) says it would: one JSON file per document, so the difference can be studied without Google.
// It holds only document content (documents.get JSON of the element that differs, the requests sent), never a
// token or other auth data:
//   - the first line of the page that differs (before → after);
//   - the requests sent, in order (each with its place in the batch);
//   - the first top-level body element whose content differs between Google's result and the local model's, as
//     the reader sees it (docs-normal.ts: a dropped `false` or joined runs are no difference) — a paragraph, or
//     the whole table that holds the change — as the copy was BEFORE the batch, AFTER it, and as
//     the local model has it after the same requests; and the path of the first differing value inside it;
//   - the requests whose indexes fall in that element (before the batch), and the nearest one on each side;
//   - the inline images before and after the batch, each with where it sits, size, crop, contentUri host;
//   - the first tab's named styles (a run's unset bold or italic comes from them, text-marks.js).
// The requests do not add or remove top-level elements, so the same position names the same element in all three.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { type ImageInfo, imagesOf, normalised } from './docs-normal.js';

type Json = Record<string, any>;

export interface CopyDifference {
  documentId: string;
  label: string;
  /** the first differing line of the compiled page, as changeOf words it */
  line: string;
  requests: readonly unknown[];
  /** documents.get of the copy before the batch, after it, and the local model's result */
  before: Json;
  after: Json;
  local: Json;
}

export interface Diagnostic {
  documentId: string;
  label: string;
  line: string;
  /** the first tab's namedStyles, as the copy had them before the batch (null: none in the answer) */
  namedStyles: Json | null;
  requests: Array<{ order: number; request: unknown }>;
  element: {
    /** position in the body's content; null when Google's result and the model's agree on every element */
    position: number | null;
    /** the first differing value inside the element, Google's result vs the model's (`table.tableRows[1]…`) */
    differsAt: string | null;
    before: Json | null;
    after: Json | null;
    local: Json | null;
  };
  /** the inline images of the copy before and after the batch (an image that changed has a new object ID) */
  images: { before: ImageInfo[]; after: ImageInfo[] };
  /** requests touching the element (indexes before the batch), and the nearest one on each side */
  nearby: Array<{ order: number; request: unknown; relation: 'touches' | 'before' | 'after' }>;
}

const bodyOf = (document: Json): Json[] => (document.tabs?.[0]?.documentTab ?? document).body?.content ?? [];

/** The diagnostic of one document whose copy came out otherwise than the model. */
export function diagnosticOf(difference: CopyDifference): Diagnostic {
  const [before, after, local] = [difference.before, difference.after, difference.local].map(bodyOf);
  const position = firstDifferent(after ?? [], local ?? []);
  const at = (content: Json[] | undefined) => (position === null ? null : (content?.[position] ?? null));
  const element = at(before);
  const requests = difference.requests.map((request, i) => ({ order: i + 1, request }));
  return {
    documentId: difference.documentId,
    label: difference.label,
    line: difference.line,
    namedStyles: (difference.before.tabs?.[0]?.documentTab ?? difference.before).namedStyles ?? null,
    requests,
    element: {
      position,
      differsAt: position === null ? null : pathOfDifference(normalised(at(after)), normalised(at(local))),
      before: element,
      after: at(after),
      local: at(local),
    },
    images: { before: imagesOf(difference.before), after: imagesOf(difference.after) },
    nearby: element === null ? [] : nearbyRequests(requests, element),
  };
}

/** The first position whose element differs as the reader sees it (docs-normal.ts); null: none. */
function firstDifferent(a: readonly Json[], b: readonly Json[]): number | null {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    if (JSON.stringify(normalised(a[i])) !== JSON.stringify(normalised(b[i]))) return i;
  }
  return null;
}

/** The path of the first value that differs between a and b (`` when they differ at the top). */
function pathOfDifference(a: unknown, b: unknown, at = ''): string | null {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return at;
  if (Array.isArray(a) !== Array.isArray(b)) return at;
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  for (const key of keys) {
    const inner = Array.isArray(a) ? `${at}[${key}]` : at === '' ? key : `${at}.${key}`;
    const found = pathOfDifference((a as Json)[key], (b as Json)[key], inner);
    if (found !== null) return found;
  }
  return at;
}

/** Every index a request names (ranges, locations, table starts). */
function indexesOf(request: unknown): number[] {
  const text = JSON.stringify(request);
  return [...text.matchAll(/"(?:startIndex|endIndex|index)":(\d+)/g)].map((m) => Number(m[1]));
}

/** The requests whose indexes fall in [start, end] of the element, and the nearest one below and above it. */
function nearbyRequests(requests: Diagnostic['requests'], element: Json): Diagnostic['nearby'] {
  const start = (element.startIndex as number | undefined) ?? 0;
  const end = (element.endIndex as number | undefined) ?? start;
  const placed = requests.map((r) => ({ ...r, indexes: indexesOf(r.request) }));
  const touching = placed.filter((r) => r.indexes.some((i) => i >= start && i <= end));
  const below = nearest(
    placed.filter((r) => r.indexes.length > 0 && Math.max(...r.indexes) < start),
    'max',
  );
  const above = nearest(
    placed.filter((r) => r.indexes.length > 0 && Math.min(...r.indexes) > end),
    'min',
  );
  return [
    ...(below ? [{ order: below.order, request: below.request, relation: 'before' as const }] : []),
    ...touching.map((r) => ({ order: r.order, request: r.request, relation: 'touches' as const })),
    ...(above ? [{ order: above.order, request: above.request, relation: 'after' as const }] : []),
  ];
}

function nearest<T extends { indexes: number[] }>(items: T[], side: 'max' | 'min'): T | undefined {
  const key = (r: T) => (side === 'max' ? Math.max(...r.indexes) : -Math.min(...r.indexes));
  return items.reduce<T | undefined>((best, r) => (best === undefined || key(r) > key(best) ? r : best), undefined);
}

/** Writes the diagnostic as `<dir>/<document ID>-<time>.json`; returns the file's path. */
export async function writeDiagnostic(dir: string, diagnostic: Diagnostic, now: number): Promise<string> {
  await mkdir(dir, { recursive: true });
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, `${diagnostic.documentId.replace(/[^A-Za-z0-9_-]/g, '_')}-${stamp}.json`);
  await writeFile(file, `${JSON.stringify(diagnostic, null, 2)}\n`);
  return file;
}

/** The diagnostic written for a copy that came out otherwise: ` (details: <file>)`, or why it could not be. */
export async function recordDifference(dir: string, difference: CopyDifference, now: number): Promise<string> {
  try {
    return ` (details: ${await writeDiagnostic(dir, diagnosticOf(difference), now)})`;
  } catch (error) {
    return ` (no details file: ${error instanceof Error ? error.message : String(error)})`;
  }
}
