// Multipart writes of the S3 adapter (s3-multipart.ts) against the real SeaweedFS: the shared conformance, which
// includes a conditional completion over an existing key (M4). A part number written twice (M3): SeaweedFS 4.48 keeps
// both and joins the one the named token names (AWS S3 refuses the older token). The upload route never writes a part
// number twice anyway (src/files/upload/parts.ts).
// Unreachable store → these tests FAIL; FOLIWAKE_SKIP_STORE=1 → skip.
import { after, before, describe } from 'node:test';

import { createTestBucket, s3Environment } from './helpers.js';
import { defineMultipartConformance } from './multipart-conformance.js';

const env = await s3Environment();

describe('SeaweedFS multipart', { skip: env.skip }, () => {
  let bucket;
  let store;
  before(async () => {
    bucket = await createTestBucket(env);
    store = bucket.makeStore({ timeoutMs: 30_000 });
  });
  after(async () => bucket?.cleanup());

  defineMultipartConformance(() => ({ store }), { refusesReplacedToken: false });
});
