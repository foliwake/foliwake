#!/usr/bin/env node
// Writes expected.json, the golden values of the structured-content vectors. Run after `pnpm build` only when a
// record format or digest rule of docs/contracts/structured-content.md changes on purpose:
//   node packages/tabular-core/vectors/structured/build.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as lib from '../../dist/index.js';
import { computeVectors } from './compute.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const inputs = JSON.parse(readFileSync(path.join(DIR, 'inputs.json'), 'utf8'));
const expected = computeVectors(lib, inputs);
writeFileSync(path.join(DIR, 'expected.json'), `${JSON.stringify(expected, null, 2)}\n`);
console.log(`${Object.keys(expected.versions).length} versions, ${expected.bindings.length} bindings`);
