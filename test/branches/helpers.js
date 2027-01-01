// Helpers for branch-selection tests: memory store, temp database, fake
// prepared code releases and a fake live site (no publisher involved).
import '../isolate-ledger.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { codeReleaseId } from '../../dist/publish/records.js';
import { createBranchManager } from '../../dist/branches/index.js';
import { canonicalBytes } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { putImmutable } from '../../dist/store/immutable.js';

const dirs = [];

export async function tempDb() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-branch-test-'));
  dirs.push(dir);
  return path.join(dir, 'state', 'publisher.sqlite');
}

export async function cleanup() {
  while (dirs.length) await rm(dirs.pop(), { recursive: true, force: true });
}

export async function setup(options = {}) {
  const store = options.store ?? createMemoryStore();
  const dbPath = options.dbPath ?? (await tempDb());
  const manager = await createBranchManager({ store, dbPath, ...options });
  return { store, dbPath, manager };
}

export const sha = () => `git:${randomBytes(20).toString('hex')}`;

/** Uploads a minimal prepared code release record; returns its ID. */
export async function fakeCode(store) {
  const record = {
    schema: 'code-release/1',
    html_contract: 1,
    shell: 'shell.json',
    component_assets: 'components/components.json',
    files: {},
    fixture: sha(),
  };
  const id = codeReleaseId(record);
  await putImmutable(store, `code-releases/${id}.json`, canonicalBytes(record), 'application/json');
  return id;
}

/** Writes refs/live.json + one site release pointing at `codeRelease`. */
export async function fakeLive(store, codeRelease, sourceRevision = sha()) {
  const srId = `sr_${randomBytes(16).toString('hex')}`;
  const sr = {
    schema: 'site-release/1',
    site: 'test',
    content_release: 'cr_x',
    code_release: codeRelease,
    html_contract: 1,
    parent: null,
    source_revision: sourceRevision,
  };
  await putImmutable(store, `site-releases/${srId}.json`, canonicalBytes(sr), 'application/json');
  await store.putCreateOnly(
    'refs/live.json',
    canonicalBytes({ schema: 'site-ref/1', site: 'test', channel: 'live', generation: 1, site_release: srId }),
    'application/json',
  );
  return { srId, sourceRevision };
}

export async function readJson(store, key) {
  const result = await store.get(key);
  if (result.status !== 'ok') return null;
  return JSON.parse(result.body.toString('utf8'));
}

export const writesTo = (store, key, from = 0) =>
  store.log.slice(from).filter(([op, k]) => (op === 'putCreateOnly' || op === 'putIfMatch') && k === key);

export const allWrites = (store, from = 0) =>
  store.log.slice(from).filter(([op]) => op === 'putCreateOnly' || op === 'putIfMatch');
