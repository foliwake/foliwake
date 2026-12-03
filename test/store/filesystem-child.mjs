// A child process for filesystem-processes.test.js. argv: <mode> <root> [key] [token].
// Prints one JSON line with its result. In the `hang-*` modes it prints {"ready":true} from inside
// the open transaction and then blocks until the parent kills it; `churn-sidecar` prints it and loops.
import { closeSync, openSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';

import { DATABASE_FILE, createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

const [mode, root, key, token] = process.argv.slice(2);
const print = (value) => writeSync(1, `${JSON.stringify(value)}\n`);
const hang = () => {
  print({ ready: true });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); // blocks this process until killed
};
// Wait for the parent's start signal (one byte on stdin) so the racers start together.
const start = () => new Promise((resolve) => process.stdin.once('data', resolve));

try {
  if (mode === 'open') {
    await start();
    const store = createFilesystemStore({ root });
    const created = await store.putCreateOnly(`opened/${process.pid}`, Buffer.from(String(process.pid)));
    print({ rootId: store.rootId, createdSchema: store.createdSchema, wrote: created.status });
    store.close();
  } else if (mode === 'create') {
    const store = createFilesystemStore({ root });
    print({ opened: true });
    await start();
    const result = await store.putCreateOnly(key, Buffer.from(`by ${process.pid}`));
    print({ status: result.status, token: result.token ?? null, pid: process.pid });
    store.close();
  } else if (mode === 'cas') {
    const store = createFilesystemStore({ root });
    print({ opened: true });
    await start();
    const result = await store.putIfMatch(key, Buffer.from(`by ${process.pid}`), token);
    print({ status: result.status, token: result.token ?? null, pid: process.pid });
    store.close();
  } else if (mode === 'hang-write') {
    const store = createFilesystemStore({ root, hooks: { beforeCommit: hang } });
    await store.putCreateOnly(key, Buffer.from('never committed'));
  } else if (mode === 'hang-init') {
    createFilesystemStore({ root, hooks: { duringInit: hang } });
  } else if (mode === 'churn-sidecar') {
    // Creates and removes an empty private -journal sidecar of the store, as SQLite does around a
    // rollback-journal transaction, until the parent kills this process.
    const journal = path.join(root, `${DATABASE_FILE}-journal`);
    print({ ready: true });
    for (;;) {
      try {
        closeSync(openSync(journal, 'wx', 0o600));
        unlinkSync(journal);
      } catch {
        // The parent's SQLite removed or holds it: try again.
      }
    }
  } else {
    throw new Error(`unknown mode ${mode}`);
  }
} catch (error) {
  print({ error: error.message, name: error.name, kind: error.kind ?? null, problem: error.problem ?? null });
  process.exitCode = 1;
}
