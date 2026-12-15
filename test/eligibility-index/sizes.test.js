// Size math against the format's estimates for uniform hashes. The 500,000 case is measured by
// `node tools/perf/eligibility-sizes.mjs`, not here (about 5 s of build time).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ELIGIBILITY_LIMITS } from '@foliwake/release-formats/eligibility';

import { buildLive, mediaMembers, seeded } from './helpers.js';

for (const [files, bits, meanKB] of [
  [10_000, 4, 45],
  [100_000, 7, 56],
]) {
  test(`${files} uniform media names: ${bits} bits, shards of about ${meanKB} KB, all within the ceilings`, () => {
    const random = seeded(files);
    const built = buildLive(mediaMembers(random, files), []);
    assert.equal(built.status, 'indexed');
    const root = JSON.parse(Buffer.from(built.root.bytes).toString('utf8'));
    assert.equal(root.sets.media.bits, bits);
    assert.equal(built.shards.length, 2 ** bits);
    const sizes = built.shards.map((shard) => shard.bytes.length);
    const mean = sizes.reduce((sum, size) => sum + size, 0) / sizes.length / 1000;
    assert.ok(Math.abs(mean - meanKB) / meanKB < 0.1, `mean ${mean.toFixed(1)} KB against ${meanKB}`);
    assert.ok(Math.max(...sizes) < ELIGIBILITY_LIMITS.shardMaxBytes / 2);
    assert.ok(built.root.bytes.length < 76 * 2 ** bits + 300, `root ${built.root.bytes.length}`);
    assert.deepEqual(built.warnings, []);
  });
}
