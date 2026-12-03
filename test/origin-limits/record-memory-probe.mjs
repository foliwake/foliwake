// Run as a child process, one per measurement, so that each starts from a clean heap.
//   node --expose-gc record-memory-probe.mjs <entries>
// Builds a content release record of that many pages, then measures what it costs to read one: the
// bytes, the time to parse them, the memory held at the peak of the read, and the memory kept afterwards.
// Prints JSON.
import { contentReleaseBytes } from './content-record.mjs';

const entries = Number(process.argv[2]);
const toMegabytes = (bytes) => Math.round((bytes / 1024 / 1024) * 10) / 10;

function memoryInUse() {
  global.gc();
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return heapUsed + arrayBuffers;
}

function parseAndMeasurePeak(bytes, baseline) {
  const text = bytes.toString('utf8');
  const startedAt = performance.now();
  const record = JSON.parse(text);
  const parseMs = performance.now() - startedAt;
  // The bytes, their text and the parsed record are all alive here.
  const peak = memoryInUse() - baseline + bytes.length;
  return { record, parseMs, peak };
}

const bytes = contentReleaseBytes(entries);
const baseline = memoryInUse();
const { record, parseMs, peak } = parseAndMeasurePeak(bytes, baseline);
const kept = memoryInUse() - baseline;

console.log(JSON.stringify({
  entries: Object.keys(record.entries).length,
  recordBytes: bytes.length,
  recordMegabytes: toMegabytes(bytes.length),
  parseMs: Math.round(parseMs),
  peakMegabytes: toMegabytes(peak),
  keptMegabytes: toMegabytes(kept),
  keptPerRecordByte: Math.round((kept / bytes.length) * 100) / 100,
}));
