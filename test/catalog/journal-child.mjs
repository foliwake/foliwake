// A child process for journal-filesystem.test.js: a second server process on the same filesystem store root.
// argv: <root> <scope JSON> <count> <label>. Waits for one byte on stdin, commits `count` new pictures, one at a
// time, and prints one JSON line per answer, then {"done": true}.
import { writeSync } from 'node:fs';

import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { catalogOf, createPicture, request } from './journal-helpers.js';

const [root, scopeJson, count, label] = process.argv.slice(2);
const scope = JSON.parse(scopeJson);
const print = (value) => writeSync(1, `${JSON.stringify(value)}\n`);

await new Promise((resolve) => process.stdin.once('data', resolve));
const store = createFilesystemStore({ root, busyTimeoutMs: 30_000 });
const catalog = catalogOf(store, scope);
try {
  for (let n = 0; n < Number(count); n += 1) {
    const answer = await catalog.commit(request([createPicture(scope, `${label}/n${n}`, n)]));
    print(answer);
  }
  print({ done: true });
} catch (error) {
  print({ error: `${error?.code ?? error?.kind ?? error?.name}: ${error?.message}` });
} finally {
  store.close();
}
