#!/usr/bin/env node
// The compressor check of writer profile fwix-writer/1 (design Q2): the profile's members (fflate's deflate)
// against zlib, and the package's strict inflate against zlib's, on 16 KiB blocks of JSON rows. Deterministic
// input (a seeded generator); prints JSON. Numbers depend on the machine; the PR that pins a compressor records
// them with the machine and the Node version.
//
//   node bench/indexed-file-deflate.mjs [--blocks 2000]
import { performance } from 'node:perf_hooks';
import zlib from 'node:zlib';

import { DEFLATE_LEVEL, DEFLATE_MEMORY, gzipMember } from '@foliwake/indexed-file';
import { inflateRawExact } from '../packages/indexed-file/dist/inflate.js';

const BLOCK = 16_384;

function argument(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? fallback : Number(process.argv[at + 1]);
}

/** Blocks of JSON rows shaped like an opening explorer's: a hex key and a few counts. */
function blocks(count) {
  let seed = 1;
  const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
  const out = [];
  for (let b = 0; b < count; b += 1) {
    let text = '';
    while (text.length < BLOCK) {
      const position = Math.floor(next() * 2 ** 52).toString(16);
      const move = { move: 'e2e4', white: Math.floor(next() * 100), draws: 3, black: Math.floor(next() * 50) };
      text += JSON.stringify({ position, moves: [move] });
    }
    out.push(Buffer.from(text));
  }
  return out;
}

function timed(run) {
  const start = performance.now();
  const result = run();
  return { ms: performance.now() - start, result };
}

function measure(input, compress) {
  const total = input.reduce((n, b) => n + b.length, 0);
  const { ms, result } = timed(() => input.map(compress));
  const bytes = result.reduce((n, b) => n + b.length, 0);
  return { mbPerSecond: +(total / 1e6 / (ms / 1000)).toFixed(1), ratio: +(bytes / total).toFixed(4), result };
}

function inflateSpeed(input, deflated, inflate) {
  const total = input.reduce((n, b) => n + b.length, 0);
  const { ms } = timed(() => deflated.forEach((d, i) => inflate(d, input[i].length)));
  return +(total / 1e6 / (ms / 1000)).toFixed(1);
}

const input = blocks(argument('blocks', 2000));
// The profile's member: fflate's deflate (or stored blocks past the bound) in a gzip member.
const fflate = measure(input, (b) => gzipMember(b).subarray(10, -8));
const node = measure(input, (b) => zlib.deflateRawSync(b, { level: 6 }));
const report = {
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  megabytes: +(input.reduce((n, b) => n + b.length, 0) / 1e6).toFixed(1),
  fflate: { level: DEFLATE_LEVEL, mem: DEFLATE_MEMORY, mbPerSecond: fflate.mbPerSecond, ratio: fflate.ratio },
  zlib: { level: 6, mbPerSecond: node.mbPerSecond, ratio: node.ratio },
  inflate: {
    strictMbPerSecond: inflateSpeed(input, fflate.result, (d, n) => inflateRawExact(d, 0, d.length, n)),
    zlibMbPerSecond: inflateSpeed(input, fflate.result, (d) => zlib.inflateRawSync(d)),
  },
};
console.log(JSON.stringify(report, null, 2));
