// Store basics: write an object, read it back, and reopen a filesystem store.
//
//   node examples/store-basics.mjs
//
// Runs against the in-memory store and a filesystem store in a fresh temporary directory, which
// it deletes at the end. The same calls work on the S3 adapter (docs/quickstart-store.md).
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createMemoryStore } from '@foliwake/versioned-repository/store';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

async function writeAndRead(store) {
  const created = await store.putCreateOnly('notes/hello.txt', Buffer.from('Hello, store!'), 'text/plain; charset=utf-8');
  console.log(`[${store.kind}] putCreateOnly → ${created.status}`);
  const again = await store.putCreateOnly('notes/hello.txt', Buffer.from('a second write'), 'text/plain; charset=utf-8');
  console.log(`[${store.kind}] putCreateOnly again → ${again.status} (create-only never overwrites)`);
  const got = await store.get('notes/hello.txt');
  console.log(`[${store.kind}] get → ${got.status}: "${got.body.toString('utf8')}" (${got.contentType})`);
  console.log(`[${store.kind}] get of an absent key → ${(await store.get('notes/absent.txt')).status}`);
  return got.token;
}

await writeAndRead(createMemoryStore());

const temp = mkdtempSync(path.join(os.tmpdir(), 'versioned-repository-example-'));
try {
  const root = path.join(temp, 'store'); // created private (0700) on first open
  const store = createFilesystemStore({ root });
  const token = await writeAndRead(store);
  store.close();

  const reopened = createFilesystemStore({ root });
  const got = await reopened.get('notes/hello.txt');
  console.log(`[filesystem] after reopening: "${got.body.toString('utf8')}", same token: ${got.token === token}`);
  reopened.close();
} finally {
  rmSync(temp, { recursive: true, force: true });
}
console.log('store-basics: done');
