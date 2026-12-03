// The Workers' example configurations: nothing real in them, and everything the Workers read named.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/** Lower-case private names from FOLIWAKE_PRIVATE_NAMES (comma-separated); empty where it is not set. */
function privateNames() {
  return (process.env.FOLIWAKE_PRIVATE_NAMES ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../packages/worker-origin');

const LONG_HEX = /\b[0-9a-f]{32,}\b/i;
const ACCESS_KEY_NAMES = /S3_ACCESS_KEY_ID|S3_SECRET_ACCESS_KEY|CF_PURGE_TOKEN/;

function withoutComments(text) {
  return text.split('\n').filter((line) => !line.trimStart().startsWith('//')).join('\n');
}

function exampleOf(worker) {
  const text = readFileSync(path.join(WORKER_DIR, `wrangler.${worker}.example.jsonc`), 'utf8');
  return { text, config: JSON.parse(withoutComments(text)) };
}

function gitIgnores(file) {
  const result = spawnSync('git', ['check-ignore', '--no-index', '-q', file], { cwd: WORKER_DIR });
  return result.status === 0;
}

for (const worker of ['delivery', 'broker']) {
  test(`the ${worker} example holds no real id or secret`, () => {
    const { text, config } = exampleOf(worker);
    assert.doesNotMatch(text, LONG_HEX, 'no account id or key');
    assert.doesNotMatch(text, /foliwake\.dev/i, 'no real hostname');
    // Private names are not kept in this repository: CI passes them in FOLIWAKE_PRIVATE_NAMES.
    for (const name of privateNames()) assert.ok(!text.toLowerCase().includes(name), 'no private name');
    assert.equal(config.workers_dev, false, 'no workers.dev address');
    assert.equal(config.preview_urls, false, 'no preview addresses');
    assert.deepEqual(Object.keys(config.vars).filter((name) => ACCESS_KEY_NAMES.test(name)), [], 'secrets are not variables');
  });

  test(`a real ${worker} configuration is ignored by git`, () => {
    assert.ok(gitIgnores(`wrangler.${worker}.jsonc`));
  });
}

test('no wrangler.jsonc: every command has to name its configuration', () => {
  assert.equal(existsSync(path.join(WORKER_DIR, 'wrangler.jsonc')), false);
});

test('the delivery example binds the broker, which has no route', () => {
  const delivery = exampleOf('delivery').config;
  const broker = exampleOf('broker').config;
  assert.deepEqual(delivery.services.map((service) => service.binding), ['READ_BROKER']);
  assert.equal(broker.routes, undefined);
});

test('the store settings are the broker\'s alone', () => {
  const delivery = exampleOf('delivery').config;
  const broker = exampleOf('broker').config;
  assert.deepEqual(Object.keys(delivery.vars).filter((name) => name.startsWith('S3_')), []);
  assert.deepEqual(Object.keys(broker.vars).filter((name) => name.startsWith('S3_')), ['S3_ENDPOINT', 'S3_BUCKET', 'S3_REGION']);
});

test('both examples ask for CPU time, and the delivery example names the asset ceiling', () => {
  for (const worker of ['delivery', 'broker']) assert.equal(exampleOf(worker).config.limits.cpu_ms, 30000);
  assert.equal(exampleOf('delivery').config.vars.MAX_ASSET_BYTES, String(100 * 1024 * 1024));
  assert.equal(exampleOf('broker').config.vars.MAX_ASSET_BYTES, undefined);
});
