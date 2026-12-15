// What both runs of the combined-peak benchmark share (MEASUREMENT ONLY): the objects, the caches, the
// index reader through the admission module, memory figures. Runtime-neutral: memory, store, decoder and
// garbage collection are passed in.
import { holdShard } from '../format/held.js';
import { parseRoot } from '../format/parse.js';
import { type PieceKind } from '../work/limits.js';
import { createWorkGate, type WorkGate } from '../work/gate.js';
import { createPieceWork, type PieceOutcome, type PieceReader, type PieceWork } from '../work/pieces.js';
import {
  type BenchAsset,
  type BenchObject,
  type BenchShard,
  CHANNEL,
  SITE,
  assetFiles,
  largestRecordWithin,
  pieceKey,
  rootsAtCeiling,
  shardsAtCeiling,
} from './fixtures.js';
import type { BenchPlugins, BenchStore, MemoryUsage } from './plugins.js';

export { pieceKey };

export const MEBIBYTE = 1024 * 1024;
export const RECORD_KEY = 'records/bench';
export const heldBytes = (usage: MemoryUsage) => usage.heapUsed + usage.arrayBuffers;

/** The figures of one benchmark run (the launcher's options, in bytes and milliseconds). */
export interface BenchOptions {
  requests: number;
  roots: number;
  shards: number;
  pieces: number;
  bytesAtOnce: number;
  waitMs: number;
  latencyMs: number;
  cacheMiB: number;
  recordBytes: number;
  copies: number;
  copyMiB: number;
  sampleMs: number;
  holdTimeoutMs: number;
}

interface BuiltObjects {
  objects: Map<string, Uint8Array>;
  pieces: Map<string, BenchObject | BenchShard>;
  roots: BenchObject[];
  shards: BenchShard[];
  record: BenchObject;
  assets: BenchAsset[];
}

/** The objects in a store, the caches filled, and the live memory with the caches. */
export interface Prepared extends BuiltObjects {
  store: BenchStore;
  caches: unknown[];
  cachesBytes: number;
  withCaches: number;
}

/** What a piece read gives a request: the parsed piece, or why it is not usable. */
export type PieceValue = { status: 'ok'; value: unknown } | { status: 'missing' | 'oversize' } | RefusedPiece;
type RefusedPiece = { status: 'refused'; code: string };

function buildObjects(options: BenchOptions): BuiltObjects {
  const roots = rootsAtCeiling(options.roots);
  const shards = shardsAtCeiling(options.shards);
  const record = largestRecordWithin(options.recordBytes);
  const assets = assetFiles(options.copies, options.copyMiB);
  const objects = new Map([[RECORD_KEY, record.bytes]]);
  const pieces = new Map<string, BenchObject | BenchShard>();
  for (const piece of [...roots, ...shards]) {
    objects.set(pieceKey(piece.digest), piece.bytes);
    pieces.set(pieceKey(piece.digest), piece);
  }
  for (const asset of assets) objects.set(asset.key, asset.bytes);
  return { objects, pieces, roots, shards, record, assets };
}

/** Memory now, after a collection when the runtime offers one: live memory, no garbage. */
export function liveBytes(plugins: BenchPlugins): number {
  plugins.collectGarbage?.();
  return heldBytes(plugins.memory());
}

// Parsed records held until the memory they add reaches `cacheMiB`: the record, body and index caches of an
// origin at their limits. Measured after a collection each time, so garbage of the parse is not counted.
function fillCaches(cacheMiB: number, plugins: BenchPlugins): unknown[] {
  const text = new TextDecoder().decode(largestRecordWithin(MEBIBYTE).bytes);
  const start = liveBytes(plugins);
  const held: unknown[] = [];
  while (liveBytes(plugins) - start < cacheMiB * MEBIBYTE) held.push(JSON.parse(text));
  return held;
}

/** The objects in a store, the caches filled, and the live memory before and after the caches. */
export function prepare(options: BenchOptions, plugins: BenchPlugins): Prepared {
  const built = buildObjects(options);
  const store = plugins.createStore({ objects: built.objects, latencyMs: options.latencyMs });
  const beforeCaches = liveBytes(plugins);
  const caches = fillCaches(options.cacheMiB, plugins);
  const withCaches = liveBytes(plugins);
  return { ...built, store, caches, cachesBytes: withCaches - beforeCaches, withCaches };
}

/** Parses an index piece by its kind, against the context it was built for. */
function parsePiece(bytes: Uint8Array, kind: PieceKind, piece: BenchObject | BenchShard) {
  const { digest } = piece;
  if (kind === 'root') return parseRoot(bytes, { digest, site: SITE, channel: CHANNEL });
  return holdShard(bytes, { digest, ...(piece as BenchShard).context });
}

/** What runs while the bytes and the parsed piece of one read are both alive. */
export type AfterParse = (bytes: Uint8Array, parsed: { ok: boolean }) => Promise<unknown>;

/**
 * The reader of index pieces. `afterParse(bytes, value)` runs while the bytes and the parsed piece are both
 * alive, before the reservation can be released. A missing, oversize or refused piece is a value, as in
 * the origin; only `ok` is a usable piece.
 */
export function pieceReader(prepared: Prepared, afterParse: AfterParse): PieceReader<PieceValue> {
  return async ({ key, kind, declare }) => {
    const opened = await prepared.store.open(key);
    if (!opened) return { status: 'missing' };
    if (!declare(opened.size)) return { status: 'oversize' };
    const bytes = await opened.read();
    const parsed = parsePiece(bytes, kind, prepared.pieces.get(key)!);
    await afterParse(bytes, parsed);
    return parsed.ok ? { status: 'ok', value: parsed.value } : { status: 'refused', code: parsed.code };
  };
}

/** Index pieces for the held run: every root, then the shards, `count` in all, cycling when there are fewer. */
export function pieceKeys(prepared: Prepared, count: number): { key: string; kind: PieceKind }[] {
  const asKeys = (pieces: BenchObject[], kind: PieceKind) =>
    pieces.map((piece) => ({ key: pieceKey(piece.digest), kind }));
  const all = [...asKeys(prepared.roots, 'root'), ...asKeys(prepared.shards, 'shard')];
  return Array.from({ length: count }, (_, n) => all[n % all.length]);
}

export function indexWork(
  options: BenchOptions,
  read: PieceReader<PieceValue>,
): { gate: WorkGate; work: PieceWork<PieceValue> } {
  const gate = createWorkGate({ piecesAtOnce: options.pieces, bytesAtOnce: options.bytesAtOnce });
  const work = createPieceWork({ share: gate.share(), read, waitMs: options.waitMs });
  return { gate, work };
}

/** The outcome of one piece for a report: `ok`, a reader's refusal, or the admission's `busy`/`aborted`. */
export function pieceOutcome(outcome: PieceOutcome<PieceValue>): string {
  return outcome.status === 'read' ? outcome.value.status : outcome.reason;
}

/** Counts of each outcome. */
export function tally(outcomes: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const outcome of outcomes) counts[outcome] = (counts[outcome] ?? 0) + 1;
  return counts;
}

export async function recordRead(prepared: Prepared, decodeRecord: BenchPlugins['decodeRecord']) {
  const opened = await prepared.store.open(RECORD_KEY);
  const bytes = await opened!.read();
  const value = decodeRecord(bytes, { key: RECORD_KEY, digest: prepared.record.digest });
  return { bytes, value };
}

export async function assetCopy(prepared: Prepared, asset: BenchAsset): Promise<Uint8Array> {
  const opened = await prepared.store.open(asset.key);
  const bytes = await opened!.read();
  await crypto.subtle.digest('SHA-256', bytes);
  return bytes;
}
