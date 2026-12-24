// Several server processes committing to one catalog journal on one filesystem store root
// (docs/contracts/media-catalog.md §3.1; the filesystem store allows several processes of one user on one root).
// Every change is applied once, every process gets its own answers, and the chain has no gap.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { catalogOf, freshScope } from './journal-helpers.js';

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'journal-child.mjs');
const PROCESSES = 4;
const EACH = 50;
const CHILD_MS = 90_000;

const base = mkdtempSync(path.join(os.tmpdir(), 'foliwake-catalog-procs-'));
const children = new Set();
after(() => {
  for (const proc of children) proc.kill('SIGKILL');
  rmSync(base, { recursive: true, force: true });
});

/** Starts a committing child; resolves its JSON lines when it exits (killed after CHILD_MS). */
function committer(root, scope, label) {
  const proc = spawn(process.execPath, ['--no-warnings', CHILD, root, JSON.stringify(scope), String(EACH), label]);
  children.add(proc);
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (chunk) => (stdout += chunk));
  proc.stderr.on('data', (chunk) => (stderr += chunk));
  const timer = setTimeout(() => proc.kill('SIGKILL'), CHILD_MS);
  const done = new Promise((resolve) => {
    proc.once('exit', (code, signal) => {
      clearTimeout(timer);
      children.delete(proc);
      const lines = stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      resolve({ code, signal, lines, stderr });
    });
  });
  return { go: () => proc.stdin.end('g'), done };
}

test(`${PROCESSES} server processes on one root racing ${PROCESSES * EACH} commits`, { timeout: 120_000 }, async () => {
  const root = path.join(base, 'root');
  createFilesystemStore({ root }).close();
  const scope = freshScope();
  const running = Array.from({ length: PROCESSES }, (_, index) => committer(root, scope, `p${index}`));
  for (const child of running) child.go();
  const results = await Promise.all(running.map((child) => child.done));
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.lines.at(-1), { done: true }, JSON.stringify(result.lines.at(-1)));
  }
  const answers = results.flatMap((result) => result.lines.slice(0, -1));
  assert.equal(answers.length, PROCESSES * EACH);
  assert.ok(answers.every((answer) => answer.result === 'applied'));
  assert.equal(new Set(answers.map((answer) => answer.seq)).size, PROCESSES * EACH, 'one entry per commit');
  const store = createFilesystemStore({ root });
  try {
    const { state, root } = await catalogOf(store, scope).read();
    assert.equal(Object.keys(state.items).length, PROCESSES * EACH);
    assert.deepEqual([state.seq, root.tip.seq, root.generation], Array(3).fill(PROCESSES * EACH + 1));
    const applied = Object.values(state.requests).filter((record) => record.result === 'applied');
    assert.equal(applied.length, PROCESSES * EACH + 1, 'the opening and one entry per commit, no gap');
  } finally {
    store.close();
  }
});
