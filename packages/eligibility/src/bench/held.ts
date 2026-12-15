// The held run of the combined-peak benchmark (MEASUREMENT ONLY): the record (bytes and parsed value), every
// asset copy and every admitted index piece (bytes and parsed value) are held at one barrier until all of
// them are there at once. Then live memory is measured: the simultaneous occupancy of 7.6, not a sample.
import type { WorkGate } from '../work/gate.js';
import type { BenchAsset } from './fixtures.js';
import type { BenchPlugins } from './plugins.js';
import {
  type BenchOptions,
  type Prepared,
  assetCopy,
  indexWork,
  liveBytes,
  pieceKeys,
  pieceOutcome,
  pieceReader,
  recordRead,
  tally,
} from './common.js';

const POLL_MS = 1;

type Party = 'record' | 'asset' | 'piece';

interface Barrier {
  held: Record<Party, number>;
  bytes: Record<Party, number>;
  hold(party: Party, size: number): Promise<void>;
  open(): void;
}

/** What the held run measured. */
export interface HeldResult {
  heldBytes: number;
  heldPieces: number;
  heldPieceDeclaredBytes: number;
  heldPieceBytes: number;
  heldAssetBytes: number;
  recordBytes: number;
  outcomes: Record<string, number>;
}

/**
 * Parties wait at `hold` until `open` is called; later parties pass at once. Each held party counts with the
 * bytes it actually received, so the report says what was held, not what the fixtures hold.
 */
function createBarrier(): Barrier {
  const held = { record: 0, asset: 0, piece: 0 };
  const bytes = { record: 0, asset: 0, piece: 0 };
  let opened = false;
  let openAll: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    openAll = resolve;
  });
  return {
    held,
    bytes,
    hold(party, size) {
      if (opened) return Promise.resolve();
      held[party] += 1;
      bytes[party] += size;
      return gate;
    },
    open() {
      opened = true;
      openAll();
    },
  };
}

// Everything is held when the record and every copy arrived, and every admitted piece is at the barrier:
// while they are held nothing is released, so no further piece can be admitted.
function isAllHeld(barrier: Barrier, gate: WorkGate, copies: number): boolean {
  const { record, asset, piece } = barrier.held;
  return record === 1 && asset === copies && piece > 0 && piece === gate.usage().pieces;
}

async function untilAllHeld(barrier: Barrier, gate: WorkGate, options: BenchOptions): Promise<void> {
  const giveUpAt = Date.now() + options.holdTimeoutMs;
  while (!isAllHeld(barrier, gate, options.copies)) {
    if (Date.now() > giveUpAt) throw new Error(`not all held after ${options.holdTimeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

// The record must decode to a value: a decoder that returns nothing measured nothing.
async function heldRecord(prepared: Prepared, decodeRecord: BenchPlugins['decodeRecord'], barrier: Barrier) {
  const { bytes, value } = await recordRead(prepared, decodeRecord);
  if (value === undefined || value === null) throw new Error('the decoder returned no record');
  await barrier.hold('record', bytes.length);
  return { size: bytes.length, value };
}

async function heldCopy(prepared: Prepared, asset: BenchAsset, barrier: Barrier): Promise<number> {
  const bytes = await assetCopy(prepared, asset);
  await barrier.hold('asset', bytes.length);
  return bytes.length;
}

/** Runs the held scenario on prepared objects and caches. */
export async function runHeld(options: BenchOptions, plugins: BenchPlugins, prepared: Prepared): Promise<HeldResult> {
  plugins.collectGarbage?.();
  const barrier = createBarrier();
  // The closure keeps the bytes and the parsed piece alive until the barrier opens.
  const holdPiece = (bytes: Uint8Array, parsed: { ok: boolean }) =>
    barrier.hold('piece', bytes.length).then(() => [bytes.length, parsed.ok]);
  const read = pieceReader(prepared, holdPiece);
  const { gate, work } = indexWork(options, read);
  const pieces = pieceKeys(prepared, options.requests).map(({ key, kind }) => work.get(key, kind));
  const background = [
    heldRecord(prepared, plugins.decodeRecord, barrier),
    ...prepared.assets.map((asset) => heldCopy(prepared, asset, barrier)),
  ];
  await untilAllHeld(barrier, gate, options);
  const occupancy = liveBytes(plugins) - prepared.withCaches;
  const usage = gate.usage();
  const received = { ...barrier.bytes };
  barrier.open();
  const [outcomes] = await Promise.all([Promise.all(pieces), Promise.all(background)]);
  return {
    heldBytes: occupancy,
    heldPieces: usage.pieces,
    heldPieceDeclaredBytes: usage.bytes,
    heldPieceBytes: received.piece,
    heldAssetBytes: received.asset,
    recordBytes: received.record,
    outcomes: tally(outcomes.map(pieceOutcome)),
  };
}
