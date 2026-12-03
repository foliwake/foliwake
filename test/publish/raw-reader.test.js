// R3 P5 (plan §4 P5): the package's raw reader for the existing Foliwake layout. It resolves today's
// keys, performs exactly one GET per call, never caches, returns objects unchanged and records as
// missing / ok / invalid-json (with the original SyntaxError), and lets StoreError through unchanged.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createRawReader } from '@foliwake/versioned-repository/foliwake-records';
import { StoreError, createMemoryStore } from '@foliwake/versioned-repository/store';

const SR = `sr_${'1'.repeat(32)}`;
const CR = `cr_${'2'.repeat(64)}`;
const CD = `cd_${'3'.repeat(64)}`;

function counted(store) {
  const keys = [];
  return { keys, store: { get: (key) => (keys.push(key), store.get(key)) } };
}

test('record keys are exactly today\'s keys, per channel', async () => {
  const { keys, store } = counted(createMemoryStore());
  const reader = createRawReader(store);
  await reader.readRefRecord('live');
  await reader.readRefRecord('preview');
  await reader.readSiteReleaseRecord('live', SR);
  await reader.readSiteReleaseRecord('preview', SR);
  await reader.readContentReleaseRecord('live', CR);
  await reader.readContentReleaseRecord('preview', CR);
  await reader.readCodeReleaseRecord(CD);
  assert.deepEqual(keys, [
    'refs/live.json',
    'refs/preview.json',
    `site-releases/${SR}.json`,
    `preview/site-releases/${SR}.json`,
    `content-releases/${CR}.json`,
    `preview/content-releases/${CR}.json`,
    `code-releases/${CD}.json`,
  ]);
});

test('missing, ok (any JSON value, with body and token) and invalid JSON (original SyntaxError)', async () => {
  const memory = createMemoryStore();
  const reader = createRawReader(memory);
  assert.deepEqual(await reader.readRecord('k/absent.json'), { status: 'missing', key: 'k/absent.json' });

  for (const text of ['{"a":1}', 'null', '42', '"text"', '[1,2]']) {
    const key = `k/${encodeURIComponent(text)}.json`;
    const { token } = await memory.putCreateOnly(key, Buffer.from(text), 'application/json');
    const got = await reader.readRecord(key);
    assert.equal(got.status, 'ok', text);
    assert.deepEqual(got.value, JSON.parse(text));
    assert.equal(got.body.toString(), text);
    assert.equal(got.token, token);
    assert.equal(got.contentType, 'application/json');
    assert.equal(got.key, key);
  }

  const bad = '{"site":';
  await memory.putCreateOnly('k/bad.json', Buffer.from(bad), 'application/json');
  const got = await reader.readRecord('k/bad.json');
  assert.equal(got.status, 'invalid-json');
  assert.ok(got.error instanceof SyntaxError);
  let expected;
  try {
    JSON.parse(bad);
  } catch (error) {
    expected = error;
  }
  assert.equal(got.error.message, expected.message, 'the error JSON.parse throws today, unchanged');
  assert.equal(got.body.toString(), bad);
});

test('readObjectRaw returns the store\'s GetResult unchanged and never parses', async () => {
  const memory = createMemoryStore();
  await memory.putCreateOnly('blobs/sha256/x', Buffer.from('<p>not json</p>'), 'text/html; charset=utf-8');
  const reader = createRawReader(memory);
  assert.deepEqual(await reader.readObjectRaw('blobs/sha256/x'), await memory.get('blobs/sha256/x'));
  assert.deepEqual(await reader.readObjectRaw('blobs/sha256/absent'), { status: 'missing' });
});

test('StoreError propagates unchanged (same instance), from records and objects', async () => {
  const failure = new StoreError('unavailable', 'down');
  const reader = createRawReader({ get: async () => { throw failure; } });
  await assert.rejects(reader.readRefRecord('live'), (error) => error === failure);
  await assert.rejects(reader.readObjectRaw('x'), (error) => error === failure);
});

test('one GET per call and no cache of its own (refs and immutable records alike)', async () => {
  const memory = createMemoryStore();
  await memory.putCreateOnly('refs/live.json', Buffer.from('{}'), 'application/json');
  await memory.putCreateOnly(`site-releases/${SR}.json`, Buffer.from('{}'), 'application/json');
  const { keys, store } = counted(memory);
  const reader = createRawReader(store);
  await reader.readRefRecord('live');
  await reader.readRefRecord('live');
  await reader.readSiteReleaseRecord('live', SR);
  await reader.readSiteReleaseRecord('live', SR);
  await reader.readRecord('k/absent.json');
  assert.equal(keys.length, 5);
});
