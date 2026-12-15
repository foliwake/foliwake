#!/usr/bin/env node
// Writes the golden vectors: one .fwix per input and vectors.json with their hashes and record digests.
// Run after `pnpm build` only when the writer profile changes on purpose:
//   node packages/indexed-file/vectors/build-vectors.mjs
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as lib from '../dist/index.js';
import { VECTORS } from './inputs.mjs';
import { buildVector, recordsDigest, vectorRecords } from './records.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const entries = [];
for (const vector of VECTORS) {
  const bytes = await buildVector(vector, lib);
  const file = `${vector.name}.fwix`;
  writeFileSync(path.join(DIR, file), bytes);
  const header = lib.decodeHeader(bytes);
  entries.push({
    name: vector.name,
    file,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    levels: header.levels,
    records: header.recordCount,
    recordsDigest: recordsDigest(vectorRecords(vector, lib)),
  });
}
const manifest = { writer: lib.WRITER_PROFILE, vectors: entries };
writeFileSync(path.join(DIR, 'vectors.json'), `${JSON.stringify(manifest, null, 2)}\n`);
for (const e of entries) console.log(`${e.file}: ${e.bytes} bytes, ${e.records} records, ${e.levels} level(s)`);
