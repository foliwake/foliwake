// The dashboard and the API of `foliwake server` share the checks of large files: one that runs is seen through both, and
// a second file waits, whichever of them asks.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore } from '../../dist/core/index.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { FWIX_TYPE, indexedFile } from '../files/indexed-helpers.js';
import { declaredOf, keyOf } from '../files/large-helpers.js';

const MiB = 1024 * 1024;

/** An indexed file over 64 MiB of many small records, whose whole check takes seconds. */
async function largeFile() {
  const bytes = await indexedFile({ records: 700_000, payloadBytes: 100 });
  assert.ok(bytes.length > 64 * MiB, `${bytes.length} bytes`);
  return bytes;
}

/** Puts files into the storage of the site past every upload, as a server leaves them that stopped before a check. */
async function store(configFile, files) {
  const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
  try {
    const { store: config } = await runtime.siteSettings('mytest');
    const opened = openStore(config);
    for (const bytes of files) await opened.putCreateOnly(keyOf(bytes), bytes, FWIX_TYPE);
  } finally {
    await closeCore(runtime);
    closeLocalStores();
  }
}

/** `api` and `dashboard`: the headers of the same account at each; `configFile`: that of the server. */
export async function assertSharedLargeChecks({ origin, configFile, api, dashboard }) {
  const first = await largeFile();
  const second = await largeFile();
  await store(configFile, [first, second]);

  async function ask(headers, operation, bytes) {
    const response = await fetch(`${origin}/api/sites/mytest/media/files/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ operation, objects: [declaredOf(bytes)] }),
    });
    const answer = await response.json();
    assert.equal(response.status, 200, JSON.stringify(answer));
    return answer.objects[0];
  }

  assert.equal((await ask(dashboard, 'upload', first)).status, 'verifying');
  const seen = await ask(api, 'check', first);
  const waiting = await ask(api, 'upload', second);
  assert.equal(seen.status, 'verifying', 'the check the dashboard began is seen through the API');
  assert.equal(waiting.code, 'FILE_CHECK_BUSY', 'a second file waits for it');

  let answer = seen;
  while (answer.status === 'verifying') {
    await sleep(answer.retryAfter * 1000);
    answer = await ask(api, 'check', first);
  }
  assert.equal(answer.status, 'present');
  assert.equal((await ask(api, 'upload', second)).status, 'verifying', 'its turn, asked through the API');
  assert.equal((await ask(dashboard, 'check', second)).status, 'verifying', 'seen through the dashboard');
}
