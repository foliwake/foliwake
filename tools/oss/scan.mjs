#!/usr/bin/env node
// Open-source hygiene scan of the engine: every tracked file that goes into the public repository
// (all of them except tools/oss/private-paths.txt) must hold no secrets, no private names, no internal hosts,
// no local paths and no references to the private history (plans, reviews, pull requests, agents).
//
//   node tools/oss/scan.mjs              scan everything public, print problems, exit 1 if any
//   node tools/oss/scan.mjs src/core     scan only these path prefixes
//   node tools/oss/scan.mjs --summary    counts per rule and per directory instead of every problem
//
// A line holding the marker `oss-scan: allow` is skipped (deliberate fakes, boundary values, privacy guards);
// say why next to it.
// Private names come from FOLIWAKE_PRIVATE_NAMES (comma-separated, case-insensitive); the list is not kept here.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { problemsOf } from './rules.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

function privatePrefixes() {
  const text = readFileSync(new URL('./private-paths.txt', import.meta.url), 'utf8');
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

function trackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
  return out.toString('utf8').split('\0').filter(Boolean);
}

function publicFiles(prefixes, only) {
  // The scan's own rules name the patterns they look for, so tools/oss is not scanned.
  const isPrivate = (path) =>
    path.startsWith('tools/oss/') || prefixes.some((prefix) => path === prefix || path.startsWith(prefix));
  const isWanted = (path) => only.length === 0 || only.some((prefix) => path.startsWith(prefix));
  return trackedFiles().filter((path) => !isPrivate(path) && isWanted(path));
}

function readText(path) {
  const buf = readFileSync(new URL(path, `file://${ROOT}`));
  return buf.subarray(0, 8000).includes(0) ? '' : buf.toString('utf8');
}

function privateNames() {
  return (process.env.FOLIWAKE_PRIVATE_NAMES ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

function countBy(problems, keyOf) {
  const files = new Map();
  for (const problem of problems) {
    const key = keyOf(problem);
    if (!files.has(key)) files.set(key, new Set());
    files.get(key).add(problem.path);
  }
  return [...files].map(([key, set]) => [set.size, key]).sort((a, b) => b[0] - a[0]);
}

function printSummary(problems) {
  const directory = (p) => p.path.split('/').slice(0, 2).join('/');
  console.log('files per rule:');
  for (const [n, rule] of countBy(problems, (p) => p.rule)) console.log(`  ${n}\t${rule}`);
  console.log('files per directory:');
  for (const [n, dir] of countBy(problems, directory)) console.log(`  ${n}\t${dir}`);
}

function main() {
  const args = process.argv.slice(2);
  const summary = args.includes('--summary');
  const only = args.filter((arg) => !arg.startsWith('--'));
  const names = privateNames();
  if (names.length === 0) console.warn('FOLIWAKE_PRIVATE_NAMES is empty: private names are not checked');
  const files = publicFiles(privatePrefixes(), only);
  const problems = files.flatMap((path) => problemsOf({ path, text: readText(path) }, names));
  if (summary) printSummary(problems);
  else for (const p of problems) console.log(`${p.path}:${p.line}: ${p.rule}: ${p.found}`);
  const fileCount = new Set(problems.map((p) => p.path)).size;
  console.log(`${problems.length} problem(s) in ${fileCount} of ${files.length} public file(s)`);
  process.exitCode = problems.length > 0 ? 1 : 0;
}

main();
