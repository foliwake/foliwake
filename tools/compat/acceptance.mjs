#!/usr/bin/env node
// The acceptance harness of container-blocks §6.1 (slice S0): compiles the same sites with two engine builds
// and fails on any difference that the allowlist does not name.
//
//   node tools/compat/acceptance.mjs --before <engine-root> --after <engine-root>
//        [--sites <manifest.json>] [--allow <allowlist.json>] [--report <report.json>] [--timeout <seconds>]
//
// Each engine root is a checkout of this repository with its dist/ built (`node tools/build.mjs`); for a base
// commit: `git worktree add --detach <dir> origin/main`, then `pnpm install --frozen-lockfile` and the build
// there. Compared per site: page bodies byte for byte, every diagnostic, the rest of each page result, the
// site's own diagnostics, block examples, the pack digest, block signatures, blocks.json, the code release
// record (the kit's digest and the release ID excepted) and `readFields` of every block root in Google Chrome;
// for the engines, every changed test file under test/. Sites: tools/compat/acceptance/manifest.mjs.
// Allowlist: tools/compat/acceptance/allowlist.mjs. Exit status: 0 pass, 1 differences, 2 the run failed.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

import { applyAllowlist, readAllowlist } from './acceptance/allowlist.mjs';
import { compareSnapshots } from './acceptance/compare.mjs';
import { readManifest } from './acceptance/manifest.mjs';
import { reportLines, shapeTotals } from './acceptance/report.mjs';
import { testChanges } from './acceptance/tests.mjs';

const COLLECT = fileURLToPath(new URL('./acceptance/collect.mjs', import.meta.url));
const DEFAULT_TIMEOUT_SECONDS = 1800;

const OPTIONS = {
  before: { type: 'string' },
  after: { type: 'string' },
  sites: { type: 'string' },
  allow: { type: 'string' },
  report: { type: 'string' },
  timeout: { type: 'string' },
};

class UsageError extends Error {}

const isUsageError = (error) => error instanceof UsageError || String(error?.code).startsWith('ERR_PARSE_ARGS');

function optionsOf(argv) {
  const { values } = parseArgs({ args: argv, options: OPTIONS, strict: true });
  if (!values.before || !values.after) throw new UsageError('--before and --after are required');
  const timeout = Number(values.timeout ?? DEFAULT_TIMEOUT_SECONDS);
  if (!Number.isFinite(timeout) || timeout <= 0) throw new UsageError('--timeout must be a positive number of seconds');
  const resolve = (value) => (value === undefined ? null : path.resolve(value));
  return {
    before: path.resolve(values.before),
    after: path.resolve(values.after),
    sites: resolve(values.sites),
    allow: resolve(values.allow),
    report: resolve(values.report),
    timeoutMs: timeout * 1000,
  };
}

/** One engine's snapshot, collected in its own process under a hard timeout. */
async function snapshotOf(engineRoot, sitesFile, dir, name, timeoutMs) {
  const out = path.join(dir, `${name}.json`);
  const options = { timeout: timeoutMs, killSignal: 'SIGTERM', maxBuffer: 16 * 1024 * 1024 };
  try {
    await promisify(execFile)(process.execPath, [COLLECT, engineRoot, sitesFile, out], options);
  } catch (error) {
    const reason = error.killed ? `timed out after ${timeoutMs / 1000} s` : String(error.stderr || error.message);
    throw new Error(`the ${name} engine (${engineRoot}) failed: ${reason.trim()}`);
  }
  return JSON.parse(await readFile(out, 'utf8'));
}

async function collectBoth(options, sites) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-acceptance-run-'));
  try {
    const sitesFile = path.join(dir, 'sites.json');
    await writeFile(sitesFile, JSON.stringify({ sites }));
    return await Promise.all([
      snapshotOf(options.before, sitesFile, dir, 'before', options.timeoutMs),
      snapshotOf(options.after, sitesFile, dir, 'after', options.timeoutMs),
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Runs the harness; returns the exit status. */
async function run(argv) {
  const options = optionsOf(argv);
  const sites = await readManifest(options.sites);
  const allowlist = await readAllowlist(options.allow);
  const tests = await testChanges(options.before, options.after);
  const [before, after] = await collectBoth(options, sites);
  const compared = compareSnapshots(before, after);
  const applied = applyAllowlist([...tests, ...compared.differences], allowlist);
  const result = { ...applied, excepted: compared.excepted };
  const totals = shapeTotals(after);
  console.log(reportLines({ before, after, result, unused: applied.unused, totals }).join('\n'));
  if (options.report) await writeFile(options.report, `${JSON.stringify({ ...result, shapes: totals }, null, 1)}\n`);
  return applied.failing.length === 0 && applied.unused.length === 0 ? 0 : 1;
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error) {
  console.error(isUsageError(error) ? `usage: ${error.message}` : (error?.stack ?? String(error)));
  process.exitCode = 2;
}
