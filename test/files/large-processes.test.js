// A large indexed file and several server processes over one SeaweedFS bucket, in parts of 5 MiB: a process killed
// during the upload, the next part on another one, a process killed right after it stored the file, and a third one
// that knows nothing of the check until the file is added again, which sends no byte.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { uploadFile } from '../../dist/files/upload/client.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';
import { largeFile, receiptOf } from './large-helpers.js';
import { MiB, localFile } from './upload-helpers.js';
import { startServer, stopped } from './upload-process.js';

const env = await s3Environment();
const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-large-processes-')));
after(() => rmSync(dir, { recursive: true, force: true }));

const PART = 5 * MiB;

describe('several server processes', { skip: env.skip, timeout: 300_000 }, () => {
  const servers = [];
  let bucket;
  let key;
  async function start() {
    const { bucket: name, ...config } = bucket.config;
    const s3 = { ...config, bucket: name };
    const own = { authDir: path.join(dir, 'auth'), scratchDir: path.join(dir, 'scratch') };
    for (const each of Object.values(own)) await mkdir(each, { recursive: true });
    const server = await startServer({ mode: 's3', s3, ...own, key, partBytes: PART, largeOver: MiB });
    key ??= server.key;
    servers.push(server);
    return server;
  }
  const clientOf = (server, extra = {}) => ({ origin: server.base, site: 'acme', token: key, pollMs: 100, ...extra });
  async function kill(server) {
    server.child.kill('SIGKILL');
    await stopped(server.child);
  }
  async function askedOf(server, file) {
    const { sha256, bytes, ext } = file;
    const answer = await fetch(`${server.base}/api/sites/acme/files/batch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'check', objects: [{ sha256, bytes, ext }] }),
    });
    return (await answer.json()).objects[0];
  }

  test('killed in the upload, killed after storing, then accepted by another', async () => {
    bucket = await createTestBucket(env);
    try {
      const bytes = await largeFile(12);
      const parts = Math.ceil(bytes.length / PART);
      assert.equal(parts, 3);
      const file = await localFile(dir, 'games.fwix', bytes);
      const store = bucket.makeStore();

      const first = await start();
      const onPart = (n) => n === 1 && kill(first);
      await assert.rejects(uploadFile(clientOf(first, { onPart }), file));

      const second = await start();
      let sent = 0;
      const dying = async (url, init) => {
        const answer = await fetch(url, init);
        if (String(url).includes('/parts/')) sent += 1;
        if (!String(url).endsWith('/complete')) return answer;
        const { status } = await answer.clone().json();
        assert.equal(status, 'verifying');
        await kill(second); // during the check, or just after it
        throw new TypeError('the server is gone');
      };
      await assert.rejects(uploadFile(clientOf(second, { fetch: dying }), file), { code: 'UPLOAD_ANSWER_LOST' });
      assert.equal(sent, parts - 1, 'the second process took the parts the first one had not');

      const third = await start();
      const hasReceipt = (await store.head(receiptOf(bytes))).status === 'ok';
      assert.equal((await askedOf(third, file)).status, hasReceipt ? 'present' : 'unverified');
      assert.deepEqual(await uploadFile(clientOf(third), file), { status: 'present', sent: 0 });
      assert.equal((await store.head(receiptOf(bytes))).status, 'ok');
      const fourth = await start();
      assert.equal((await askedOf(fourth, file)).status, 'present', 'another process trusts the receipt');
    } finally {
      for (const server of servers) server.child.kill('SIGKILL');
      await Promise.all(servers.map(({ child }) => stopped(child)));
      await bucket.cleanup();
    }
  });
});
