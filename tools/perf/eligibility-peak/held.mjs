// The held run of the combined-peak benchmark (MEASUREMENT ONLY): the record (bytes and parsed value), every
// asset copy and every admitted index piece (bytes and parsed value) are held at one barrier until all of
// them are there at once. Then live memory is measured: the simultaneous occupancy of 7.6, not a sample.
import { assetCopy, indexWork, liveBytes, pieceKeys, pieceOutcome, pieceReader, recordRead, tally } from './common.mjs';

const POLL_MS = 1;

/** Parties wait at `hold` until `open` is called; later parties pass at once. */
function createBarrier() {
  const held = { record: 0, asset: 0, piece: 0 };
  let opened = false;
  let openAll;
  const gate = new Promise((resolve) => {
    openAll = resolve;
  });
  return {
    held,
    hold(party) {
      if (opened) return Promise.resolve();
      held[party] += 1;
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
function isAllHeld(barrier, gate, copies) {
  const { record, asset, piece } = barrier.held;
  return record === 1 && asset === copies && piece > 0 && piece === gate.usage().pieces;
}

async function untilAllHeld(barrier, gate, options) {
  const giveUpAt = Date.now() + options.holdTimeoutMs;
  while (!isAllHeld(barrier, gate, options.copies)) {
    if (Date.now() > giveUpAt) throw new Error(`not all held after ${options.holdTimeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

async function heldRecord(prepared, decodeRecord, barrier) {
  const { bytes, value } = await recordRead(prepared, decodeRecord);
  await barrier.hold('record');
  return { size: bytes.length, isDecoded: value !== undefined };
}

async function heldCopy(prepared, asset, barrier) {
  const bytes = await assetCopy(prepared, asset);
  await barrier.hold('asset');
  return bytes.length;
}

/** Runs the held scenario on prepared objects and caches. */
export async function runHeld(options, plugins, prepared) {
  plugins.collectGarbage?.();
  const barrier = createBarrier();
  // The closure keeps the bytes and the parsed piece alive until the barrier opens.
  const holdPiece = (bytes, parsed) => barrier.hold('piece').then(() => [bytes.length, parsed.ok]);
  const read = pieceReader(prepared, holdPiece);
  const { gate, work } = indexWork(options, read);
  const pieces = pieceKeys(prepared, options.requests).map(({ key, kind }) => work.get(key, kind));
  const background = [
    heldRecord(prepared, plugins.decodeRecord, barrier),
    ...prepared.assets.map((asset) => heldCopy(prepared, asset, barrier)),
  ];
  await untilAllHeld(barrier, gate, options);
  const occupancy = liveBytes(plugins) - prepared.withCaches;
  const heldPieces = { ...gate.usage() };
  barrier.open();
  const [outcomes] = await Promise.all([Promise.all(pieces), Promise.all(background)]);
  return {
    heldBytes: occupancy,
    heldPieces: heldPieces.pieces,
    heldPieceDeclaredBytes: heldPieces.bytes,
    heldAssetBytes: prepared.assets.reduce((sum, asset) => sum + asset.bytes.length, 0),
    recordBytes: prepared.record.bytes.length,
    outcomes: tally(outcomes.map(pieceOutcome)),
  };
}
