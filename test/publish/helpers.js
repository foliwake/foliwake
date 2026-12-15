// Shared helpers for publisher tests.
import '../isolate-ledger.js';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const cleanups = [];

/** Runs git in `dir` (temp repositories only); returns trimmed stdout. */
export function git(dir, ...args) {
  return execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
    .toString()
    .trim();
}

/** `git init` with a local identity (this temp repository only). */
export function gitInit(dir) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Foliwake Test');
  git(dir, 'config', 'user.email', 'test@foliwake.invalid');
  git(dir, 'config', 'commit.gpgsign', 'false');
}

/** Stages components/, scripts/, styles/ (additions and deletions) and commits; returns the SHA. */
export function commitCode(dir, message = 'code') {
  git(dir, 'add', '-A', '--', 'components', 'scripts', 'styles');
  git(dir, 'commit', '-q', '--allow-empty', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/**
 * Temp working directory with copies of content/, components/, scripts/, styles/.
 * It is a Git repository whose code inputs are committed (content/
 * stays untracked: it is never a code input), because init captures code
 * from a clean commit. `git: false` leaves it a plain directory.
 */
export async function makeWorkspace({ content = true, git: withGit = true } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-pub-test-'));
  cleanups.push(dir);
  for (const sub of ['components', 'scripts', 'styles', ...(content ? ['content'] : [])]) {
    await cp(path.join(REPO, sub), path.join(dir, sub), { recursive: true });
  }
  if (withGit) {
    gitInit(dir);
    commitCode(dir, 'initial code');
  }
  return dir;
}

export async function cleanupAll() {
  while (cleanups.length) await rm(cleanups.pop(), { recursive: true, force: true });
}

/**
 * A controlled clock for `createPublisher({ now })`: time moves only when the
 * test calls `advance(ms)`, so due times (e.g. the settle delay of a final
 * purge) never depend on how fast the machine is.
 */
export function fakeClock(start = Date.parse('2026-10-18T12:00:00Z')) {
  let t = start;
  return { now: () => new Date(t), advance: (ms) => (t += ms) };
}

export function dbIn(dir, name = 'publisher.sqlite') {
  return path.join(dir, '.foliwake', name);
}

export async function open(ws, store, options = {}) {
  return createPublisher({ store, dbPath: options.dbPath ?? dbIn(ws), cwd: ws, settleDelayMs: 20, ...options });
}

/** Workspace + memory store + initialized publisher. */
export async function setup(options = {}) {
  const ws = await makeWorkspace();
  const store = options.store ?? createMemoryStore();
  const publisher = await open(ws, store, options);
  const init = await publisher.init({ requestedBy: 'test' });
  if (init.state !== 'committed' && init.state !== 'done') throw new Error(`init failed: ${JSON.stringify(init)}`);
  return { ws, store, publisher, init };
}

export async function readJson(store, key) {
  const result = await store.get(key);
  if (result.status !== 'ok') throw new Error(`missing ${key}`);
  return JSON.parse(result.body.toString('utf8'));
}

export async function live(store) {
  const ref = await readJson(store, 'refs/live.json');
  const sr = await readJson(store, `site-releases/${ref.site_release}.json`);
  const cr = await readJson(store, `content-releases/${sr.content_release}.json`);
  return { ref, sr, cr };
}

export async function editFile(ws, relative, replace) {
  const file = path.join(ws, relative);
  const text = await readFile(file, 'utf8');
  const next = typeof replace === 'function' ? replace(text) : replace;
  await writeFile(file, next);
}

export async function writeContent(ws, relative, text) {
  await writeFile(path.join(ws, 'content', relative), text);
}

/** Store calls that write: create-only (bytes, or a streamed body) and CAS. */
export const isStoreWrite = (op) => op === 'putCreateOnly' || op === 'putStreamCreateOnly' || op === 'putIfMatch';

export function writes(store, from = 0) {
  return store.log.slice(from).filter(([op]) => isStoreWrite(op));
}

export function questionsPage(answer) {
  return `---
id: questions
path: /questions
title: Questions
---

# Questions

\`\`\`component
name: accordion
items:
  - title: Can I study offline?
    answer: ${answer}
\`\`\`
`;
}

export function helpPage(text, pagePath = '/help') {
  return `---
id: help
path: ${pagePath}
title: Help
---

# Help

${text}
`;
}

/** Wraps a store and records the bytes of every putIfMatch call. */
export function recordingCas(store) {
  const calls = [];
  return {
    calls,
    store: {
      ...store,
      kind: store.kind,
      get: (key) => store.get(key),
      putCreateOnly: (key, bytes, ct) => store.putCreateOnly(key, bytes, ct),
      putIfMatch: (key, bytes, token, ct) => {
        calls.push({ key, body: Buffer.from(bytes).toString('utf8'), token });
        return store.putIfMatch(key, bytes, token, ct);
      },
    },
  };
}
