#!/usr/bin/env node
// Builds both Workers into packages/worker-origin/dist/<worker>, without deploying anything. See README.md.
//
// Each Worker is bundled from its real configuration when one exists, else from its example, so the
// build works on a clean checkout.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(WORKER_DIR, '../..');
const WORKERS = ['delivery', 'broker'];
// The version the Workers were last tested with. Set WRANGLER to use an installed one instead.
const WRANGLER_VERSION = '4.157.0';

function run(command, args, cwd) {
  const { status } = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (status !== 0) process.exit(status ?? 1);
}

function wranglerCommand() {
  if (process.env.WRANGLER) return { command: process.env.WRANGLER, prefix: [] };
  return { command: 'npx', prefix: ['--yes', `wrangler@${WRANGLER_VERSION}`] };
}

function configOf(worker) {
  const real = `wrangler.${worker}.jsonc`;
  return existsSync(path.join(WORKER_DIR, real)) ? real : `wrangler.${worker}.example.jsonc`;
}

function bundleSizeOf(outputDir) {
  const files = readdirSync(outputDir).filter((file) => file.endsWith('.js'));
  return files.reduce((total, file) => total + statSync(path.join(outputDir, file)).size, 0);
}

function buildWorker(worker) {
  const outputDir = path.join(WORKER_DIR, 'dist', worker);
  const { command, prefix } = wranglerCommand();
  const args = [...prefix, 'deploy', '--dry-run', '--config', configOf(worker), '--outdir', outputDir];
  run(command, args, WORKER_DIR);
  const kilobytes = Math.round(bundleSizeOf(outputDir) / 1024);
  console.log(`${worker}: ${kilobytes} KiB in ${path.relative(REPO_ROOT, outputDir)}, from ${configOf(worker)}`);
}

// The Workers bundle the packages' compiled output, so that comes first.
run(process.execPath, ['tools/build.mjs', '--if-stale'], REPO_ROOT);
for (const worker of WORKERS) buildWorker(worker);
