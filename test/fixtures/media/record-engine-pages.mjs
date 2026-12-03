#!/usr/bin/env node
// Records what an engine build publishes for test/fixtures/media/engine-pages-scenario.js into
// engine-pages.json. The stored file was made with origin/main 77c180e (before the site setting
// media.resize), from an exported, built tree:
//
//   node test/fixtures/media/record-engine-pages.mjs <built engine tree>
//
// It is valid only for the platform and library versions it names; the test skips otherwise.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { engineScenario } from './engine-pages-scenario.js';

if (!process.argv[2]) throw new Error('usage: record-engine-pages.mjs <built engine tree>');
const recorded = await engineScenario(path.resolve(process.argv[2]));
await writeFile(path.join(path.dirname(fileURLToPath(import.meta.url)), 'engine-pages.json'), `${JSON.stringify(recorded, null, 1)}\n`);
process.exit(0);
