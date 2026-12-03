#!/usr/bin/env node
// Local demo of browsable website history (not a test): builds the isolated
// R1–R4 + rollback fixture (test/history/fixture.js) into a FRESH
// foliwake-test-* bucket on the local SeaweedFS (127.0.0.1:8333), writes a
// project configuration next to the fixture workspace and prints how to start
// `foliwake admin` on it. Nothing hosted is touched.
//
//   pnpm build && node test/history/demo.mjs
//   node src/cli/foliwake.js admin --config <printed path> --port 0
//   → sign in with the printed link → site "hist" → History → Browse
//
// Clean up afterwards: the bucket name and workspace are printed; delete the
// bucket with test/store/helpers.js deleteTestBucket (only foliwake-test-*).
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { createTestBucket, s3Environment } from '../store/helpers.js';
import { LIVE_HOST, SITE, buildHistoryFixture } from './fixture.js';

const env = await s3Environment();
const bucket = await createTestBucket(env);
const fx = await buildHistoryFixture(bucket.makeStore());
fx.publisher.close();
const file = path.join(fx.ws, 'foliwake.config.json');
await writeFile(
  file,
  `${JSON.stringify(
    {
      version: 1,
      listeners: { livePort: 18280, previewPort: 18281 },
      sites: [
        {
          id: SITE,
          code: { root: '.', repository: null },
          sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
          storage: { endpoint: bucket.config.endpoint, bucket: bucket.bucket },
          stateDir: './.foliwake',
          liveHosts: [LIVE_HOST],
          liveUrl: `https://${LIVE_HOST}`,
          previewBaseHost: `preview.${SITE}.localhost`,
        },
      ],
    },
    null,
    2,
  )}\n`,
);
console.log(JSON.stringify({ bucket: bucket.bucket, workspace: fx.ws, config: file, releases: fx.releases, codeX: fx.codeX, codeY: fx.codeY }, null, 2));
console.log(`\nStart: node src/cli/foliwake.js admin --config ${file} --port 0 --history-port 0`);
