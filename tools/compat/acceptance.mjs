#!/usr/bin/env node
// The acceptance harness of container-blocks §6.1 (slice S0): compiles the same sites with two engine builds
// and fails on any difference. The allowlist can name only changed test expectations (acceptance/allowlist.mjs).
//
//   node tools/compat/acceptance.mjs --before <engine-root> --after <engine-root>
//        [--sites <manifest.json>] [--allow <allowlist.json>] [--report <report.json>] [--timeout <seconds>]
//        [--partial]
//
// A full run is the acceptance: it also fails when the run is incomplete (fewer than four manifest sites, no
// engine fixtures, a shape of §6.1 that no site has, a site marked `release` that builds none;
// acceptance/completeness.mjs). `--partial` compares whatever is listed and says that it is not the acceptance.
//
// Each engine root is a checkout of this repository with its dist/ built (`node tools/build.mjs`); for a base
// commit: `git worktree add --detach <dir> origin/main`, then `pnpm install --frozen-lockfile` and the build
// there. Compared per site: page bodies byte for byte, every diagnostic, the rest of each page result, the
// site's own diagnostics, block examples, the pack digest, block signatures, blocks.json, the code release
// record (the kit's digest and the release ID excepted) and `readFields` of every block root in Google Chrome;
// for the engines, every changed test file under test/. Sites: tools/compat/acceptance/manifest.mjs.
// Allowlist: tools/compat/acceptance/allowlist.mjs. Exit status: 0 pass, 1 differences, 2 the run failed.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { applyAllowlist, readAllowlist } from './acceptance/allowlist.mjs';
import { collectBoth } from './acceptance/collectors.mjs';
import { compareSnapshots } from './acceptance/compare.mjs';
import { completenessProblems, shapeTotals } from './acceptance/completeness.mjs';
import { withBrowserServer } from './acceptance/fields.mjs';
import { readManifest } from './acceptance/manifest.mjs';
import { passed, reportLines } from './acceptance/report.mjs';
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
  partial: { type: 'boolean' },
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
    partial: values.partial === true,
  };
}

/**
 * Both engines' snapshots, collected in a run folder and with a browser this process owns: both are removed
 * after both collectors have exited.
 */
async function snapshots(options, sites) {
  const runDir = await mkdtemp(path.join(os.tmpdir(), 'fw-acceptance-run-'));
  try {
    const sitesFile = path.join(runDir, 'sites.json');
    await writeFile(sitesFile, JSON.stringify({ sites }));
    const engines = { before: options.before, after: options.after };
    const common = { script: COLLECT, runDir, sitesFile, engines, timeoutMs: options.timeoutMs };
    return await withBrowserServer(({ wsEndpoint }) => collectBoth({ ...common, wsEndpoint }));
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
}

/** Runs the harness; returns the exit status. */
async function run(argv) {
  const options = optionsOf(argv);
  const sites = await readManifest(options.sites);
  const allowlist = await readAllowlist(options.allow);
  const tests = await testChanges(options.before, options.after);
  const [before, after] = await snapshots(options, sites);
  const compared = compareSnapshots(before, after);
  const applied = applyAllowlist([...tests, ...compared.differences], allowlist);
  const incomplete = completenessProblems({ sites, snapshots: { before, after } });
  const result = { ...applied, excepted: compared.excepted, incomplete, partial: options.partial };
  const totals = shapeTotals(after);
  console.log(reportLines({ before, after, result, totals }).join('\n'));
  if (options.report) await writeFile(options.report, `${JSON.stringify({ ...result, shapes: totals }, null, 1)}\n`);
  return passed(result) ? 0 : 1;
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error) {
  console.error(isUsageError(error) ? `usage: ${error.message}` : (error?.stack ?? String(error)));
  process.exitCode = 2;
}
