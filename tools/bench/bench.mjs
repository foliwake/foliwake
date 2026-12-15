#!/usr/bin/env node
// The load-test bench: a bench installation of the standard Docker package on this computer,
// histories built through the engine's real write paths, measured as they are built and afterwards.
// MEASUREMENT ONLY: it never targets anything but its own loopback Compose project. See README.md.
//
//   node tools/bench/bench.mjs image                     build foliwake-bench:<commit> from this checkout
//   node tools/bench/bench.mjs up --profile small --image <ref> [--seed <s>] [--port 18610]
//   node tools/bench/bench.mjs build <run> [--max-minutes <m>] [--pilot <ops>]
//   node tools/bench/bench.mjs measure <run>             scenarios A, C, D, E on the built run
//   node tools/bench/bench.mjs report <run>              results.json and report.md
//   node tools/bench/bench.mjs export <run> --to <dir>   copy the results (never data or secrets) to <dir>
//   node tools/bench/bench.mjs down <run>                remove the run's containers and volumes
//   node tools/bench/bench.mjs run --profile small --image <ref> [--down]   all of the above in order
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

import { build } from './lib/build-loop.mjs';
import { exportRun } from './lib/export.mjs';
import { buildImage } from './lib/image.mjs';
import { measure } from './lib/measure.mjs';
import { writeReport } from './lib/report.mjs';
import { down, up } from './lib/setup.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OPTIONS = {
  profile: { type: 'string' },
  image: { type: 'string' },
  seed: { type: 'string' },
  port: { type: 'string' },
  'max-minutes': { type: 'string' },
  pilot: { type: 'string' },
  to: { type: 'string' },
  down: { type: 'boolean' },
};

const profileFile = (name) => path.join(HERE, 'profiles', `${name}.json`);

function need(value, what) {
  if (!value) throw new Error(`missing ${what}`);
  return value;
}

async function upFrom(values) {
  const port = values.port ? Number(values.port) : undefined;
  const file = profileFile(need(values.profile, '--profile'));
  return up({ profileFile: file, image: need(values.image, '--image'), seed: values.seed, port });
}

function buildOptions(values) {
  const maxMinutes = values['max-minutes'] ? Number(values['max-minutes']) : undefined;
  return { maxMinutes, pilot: values.pilot ? Number(values.pilot) : undefined };
}

/** All steps in order; with --down, the run is torn down only after it completed and measured cleanly. */
async function runAll(values) {
  const id = await upFrom(values);
  console.log(`run ${id}`);
  const built = await build(id, buildOptions(values));
  if (!built.done) return console.log(JSON.stringify(built));
  await measure(id);
  console.log(await writeReport(id));
  if (values.down) await down(id);
}

const COMMANDS = {
  image: async () => console.log(await buildImage()),
  up: async (values) => console.log(await upFrom(values)),
  build: async (values, id) => console.log(JSON.stringify(await build(need(id, '<run>'), buildOptions(values)))),
  measure: async (_values, id) => console.log(JSON.stringify(await measure(need(id, '<run>')))),
  report: async (_values, id) => console.log(await writeReport(need(id, '<run>'))),
  export: async (values, id) => console.log(await exportRun(need(id, '<run>'), need(values.to, '--to'))),
  down: async (_values, id) => console.log(JSON.stringify(await down(need(id, '<run>')))),
  run: runAll,
};

async function main() {
  const { values, positionals } = parseArgs({ options: OPTIONS, allowPositionals: true });
  const [command, id] = positionals;
  if (!COMMANDS[command]) throw new Error(`usage: bench.mjs ${Object.keys(COMMANDS).join('|')} … (see the header)`);
  await COMMANDS[command](values, id);
}

main().catch((error) => {
  console.error(error.stack ?? String(error));
  process.exitCode = 1;
});
