// Opt-in throughput check (GA-6, evaluation §5.7): a 128 MB archive is
// parsed and every file blob-hashed at >= 80 % of plain `gunzip | sha1`
// speed on the same machine. FOLIWAKE_TAR_BENCH=1 to run.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import zlib from 'node:zlib';

import { gunzipStrict } from '../../dist/sources/acquisition/inflate.js';
import { parseTar } from '../../dist/sources/acquisition/tar.js';
import { chunks, end, file } from '../acquisition/tarbuild.js';

test('archive parse + blob hashing >= 80 % of gunzip | sha1 (opt-in)', { skip: process.env.FOLIWAKE_TAR_BENCH === '1' ? false : 'set FOLIWAKE_TAR_BENCH=1', timeout: 600_000 }, async () => {
  const parts = [];
  let size = 0;
  for (let i = 0; size < 128 * 1024 * 1024; i += 1) {
    const data = Buffer.alloc(64 * 1024 + (i % 4096), i % 251);
    for (let j = 0; j < data.length; j += 997) data[j] = (i * 31 + j) & 0xff; // some entropy
    parts.push(file(`top/docs/f${i}.bin`, data));
    size += data.length;
  }
  parts.push(end());
  const gz = zlib.gzipSync(Buffer.concat(parts), { level: 1 });
  const time = async (fn) => {
    const t = performance.now();
    await fn();
    return performance.now() - t;
  };
  const baseline = await time(async () => {
    const h = createHash('sha1');
    for await (const c of Readable.from(chunks(gz, 65536)).pipe(zlib.createGunzip())) h.update(c);
    h.digest();
  });
  const ours = await time(async () => {
    await parseTar(gunzipStrict(Readable.from(chunks(gz, 65536)), { maxInflatedBytes: 1024 ** 3, maxRatio: 1000 }), {
      onGlobal() {},
      onEntry: (h) => {
        const hash = createHash('sha1').update(`blob ${h.size}\0`);
        return { write: (b) => void hash.update(b), end: () => void hash.digest(), abort() {} };
      },
    });
  });
  console.log(`# tar bench: ${(size / 1024 / 1024).toFixed(0)} MiB inflated, ${(gz.length / 1024 / 1024).toFixed(1)} MiB gzip; gunzip|sha1 ${baseline.toFixed(0)} ms, parse+hash ${ours.toFixed(0)} ms (${((baseline / ours) * 100).toFixed(0)} %)`);
  assert.ok(baseline / ours >= 0.8, `parse+hash at ${((baseline / ours) * 100).toFixed(0)} % of gunzip|sha1`);
});
