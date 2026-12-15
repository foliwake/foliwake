// The signed-in download of a stored file (files-api.md) is not site delivery: it still sends a large indexed file
// whole, which is what `foliwake asset fetch` reads.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { uploadFile } from '../../dist/files/upload/client.js';
import { FWIX_TYPE, WHOLE_LIMIT } from '../helpers/ranges-only-site.js';
import { INDEXED_DATA, indexedFileOfSize } from './indexed-helpers.js';
import { localFile, request, startUploadApi } from './upload-helpers.js';

const T = { timeout: 120_000 };
let api;

before(async () => {
  api = await startUploadApi();
}, T);
after(() => api?.close());

test('a file over 8 MiB is downloaded whole with a key', T, async () => {
  const bytes = indexedFileOfSize(WHOLE_LIMIT + 1);
  const store = createMemoryStore();
  api.use(store, INDEXED_DATA);
  const file = await localFile(api.scratch, 'large.fwix', bytes);
  assert.equal((await uploadFile(api.client(), file)).status, 'present');
  const response = await request(api, `${file.sha256}.fwix`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), FWIX_TYPE);
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes));
});
