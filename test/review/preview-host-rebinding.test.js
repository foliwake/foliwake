// Regression: the single-site preview listener and the local dev
// server answer requests for ANY Host. Bound to loopback without a token (the
// default), a page on another site can use DNS rebinding (attacker.example →
// 127.0.0.1) to read draft HTML from the protected preview or the working
// files of `foliwake dev`. The multi-site listener is not affected: it only
// routes configured hosts.
//
// Expected: a request whose Host is not a loopback name (127.0.0.1, localhost,
// [::1], *.localhost) is refused (e.g. 421/400/404 no-store) before any draft
// is read. Observed: 200 with the draft body.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createOrigin } from '@foliwake/origin/server';
import { createDevServer } from '../../dist/server/server.js';
import { isLoopbackHost } from '@foliwake/release-formats/hosts';
import { cleanupAll, helpPage, setup, writeContent } from '../publish/helpers.js';
import { listen, rawGet } from './helpers.js';

after(cleanupAll);

const SECRET = 'DRAFT-ONLY-SECRET-R01';

test('preview origin (single site, loopback, no token) serves drafts to a foreign Host', async () => {
  const { ws, store, publisher } = await setup();
  await writeContent(ws, 'help.md', helpPage(`Draft text ${SECRET}.`));
  const previewed = await publisher.preview({ pages: ['help'], requestedBy: 'review' });
  assert.equal(previewed.state, 'done');
  publisher.close();

  const server = createOrigin({ store, channel: 'preview', log: () => {} });
  const port = await listen(server);
  try {
    const legit = await rawGet(port, '/help', `127.0.0.1:${port}`);
    assert.equal(legit.status, 200);
    assert.ok(legit.body.includes(SECRET), 'sanity: the draft is in the preview');

    const rebound = await rawGet(port, '/help', `attacker.example:${port}`);
    assert.equal(rebound.status, 421);
    assert.equal(rebound.headers['cache-control'], 'no-store');
    assert.notEqual(rebound.status, 200, 'a foreign Host must not receive preview HTML');
    for (const host of [`localhost:${port}`, `[::1]:${port}`, `main.localhost:${port}`]) {
      assert.notEqual((await rawGet(port, '/help', host)).status, 421, host);
    }
    assert.ok(!rebound.body.includes(SECRET), 'the draft text leaked to a foreign Host');
  } finally {
    server.close();
  }
});

test('dev server serves working files to a foreign Host', async () => {
  const { ws, publisher } = await setup();
  publisher.close();
  await writeContent(ws, 'help.md', helpPage(`Working copy ${SECRET}.`));
  const server = createDevServer({ cwd: ws, log: () => {} });
  const port = await listen(server);
  try {
    const rebound = await rawGet(port, '/help', 'attacker.example');
    assert.equal(rebound.status, 421);
    assert.notEqual(rebound.status, 200, 'a foreign Host must not receive working files');
    assert.equal((await rawGet(port, '/help', `127.0.0.1:${port}`)).status, 200);
    assert.equal((await rawGet(port, '/media/../help', '127.0.0.1.attacker.example')).status, 421);
    assert.ok(!rebound.body.includes(SECRET), 'the working-copy text leaked to a foreign Host');
  } finally {
    server.close();
  }
});

test('isLoopbackHost accepts loopback names only', () => {
  for (const host of ['127.0.0.1', '127.0.0.1:8081', 'localhost', 'LOCALHOST:3000', 'localhost.', 'a.localhost:8081', 'feature-x--1a2b3c4d.localhost', '[::1]', '[::1]:8081']) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of [undefined, '', 'attacker.example', 'localhost.attacker.example', '127.0.0.1.nip.io', '127.0.0.2', '[::2]:80', 'localhost:80:80', 'evil.com:8081', '0.0.0.0']) {
    assert.equal(isLoopbackHost(host), false, String(host));
  }
});

test('a preview with a token keeps answering its configured (non-loopback) host', async () => {
  const { store, publisher } = await setup();
  publisher.close();
  const token = 'x'.repeat(40);
  const server = createOrigin({ store, channel: 'preview', authToken: token, log: () => {} });
  const port = await listen(server);
  try {
    const res = await rawGet(port, '/help', 'preview.example.org');
    assert.equal(res.status, 401, 'reaches authentication, not the host refusal');
  } finally {
    server.close();
  }
});
