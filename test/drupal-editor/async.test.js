// No mutual waiting between Drupal and the engine (owner requirement,
// 2026-10-23): no integration HTTP handler calls Drupal; every mutation is
// stored and answered with 202 at once; freshness runs only in the worker,
// bounded per request (freshness.timeoutMs) and per command. Tests (i)–(l).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { A, B, SERVICE_TOKEN, createHarness, skipReason as skip } from './harness.js';

const FAST_MS = 500;

describe('Drupal editor integration: no waiting on Drupal in the API', { skip }, () => {
  let h;
  before(async () => {
    h = await createHarness();
  });
  after(async () => {
    await h?.close();
  });

  const timed = async (fn) => {
    const started = performance.now();
    const out = await fn();
    return { out, ms: performance.now() - started };
  };
  const unblock = () => {
    h.fresh.hang = false;
    for (const res of h.fresh.held.splice(0)) res.destroy();
  };

  test('(i) Drupal blocked: confirm, commands and every read answer within 500 ms; the worker fails them CANNOT_VERIFY later', async () => {
    const { target } = await h.reviewed([A]);
    h.fresh.hang = true;
    try {
      const confirm = await timed(() => h.postConfirm(target.targetId, [A]));
      assert.equal(confirm.out.status, 202, confirm.out.text);
      assert.ok(confirm.ms < FAST_MS, `confirm answered in ${confirm.ms.toFixed(0)} ms`);
      const publish = await timed(() =>
        h.api('POST', '/commands', { kind: 'publish-reviewed', idempotencyKey: h.key('pub'), actor: h.actor('publish-reviewed', [A]), pages: [A], confirmCommand: confirm.out.json.commandId }),
      );
      assert.equal(publish.out.status, 202, publish.out.text);
      assert.ok(publish.ms < FAST_MS, `publish answered in ${publish.ms.toFixed(0)} ms`);
      const upd = await timed(() => h.api('POST', '/commands', { kind: 'update-preview', idempotencyKey: h.key('upd'), actor: h.actor('update-preview', [B]), pages: [B] }));
      assert.equal(upd.out.status, 202);
      assert.ok(upd.ms < FAST_MS, `update answered in ${upd.ms.toFixed(0)} ms`);
      // Reads while the worker is stuck on Drupal.
      for (const [route, body] of [['/capabilities'], [`/reviews/${target.targetId}`], [`/pages/${A.uuid}/en/state`], ['/pages/states', { pages: [A, B] }], [`/commands/${confirm.out.json.commandId}`]]) {
        const read = await timed(() => h.api(body ? 'POST' : 'GET', route, body));
        assert.equal(read.out.status, 200, `${route}: ${read.out.text}`);
        assert.ok(read.ms < FAST_MS, `${route} answered in ${read.ms.toFixed(0)} ms`);
      }
      // The worker is bounded by the freshness timeout (2 s in the harness): CANNOT_VERIFY, and the
      // publication that depends on the confirmation fails with the same code without running.
      const confirmed = await h.waitCommand(confirm.out.json.commandId, 20_000);
      assert.equal(confirmed.state, 'failed');
      assert.equal(confirmed.error.code, 'CANNOT_VERIFY');
      const published = await h.waitCommand(publish.out.json.commandId, 20_000);
      assert.equal(published.state, 'failed');
      assert.equal(published.error.code, 'CANNOT_VERIFY');
      assert.match(published.error.message, /confirmation .* failed, so nothing was published/);
      const updated = await h.waitCommand(upd.out.json.commandId, 20_000);
      assert.equal(updated.error.code, 'CANNOT_VERIFY');
    } finally {
      unblock();
    }
  });

  test('confirm + publish back-to-back (confirmCommand) without waiting: FIFO, one publication', async () => {
    const upd = await h.update([A]);
    assert.equal(upd.state, 'preview-ready');
    const liveBefore = await h.liveEntries();
    const confirm = await h.postConfirm(upd.reviewTarget.targetId, [A]);
    const publish = await h.api('POST', '/commands', { kind: 'publish-reviewed', idempotencyKey: h.key('pub'), actor: h.actor('publish-reviewed', [A]), pages: [A], confirmCommand: confirm.json.commandId });
    assert.equal(confirm.status, 202);
    assert.equal(publish.status, 202);
    const done = await h.waitCommand(publish.json.commandId);
    assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
    const confirmed = await h.waitCommand(confirm.json.commandId);
    assert.equal(done.reviewRecord.recordId, confirmed.reviewRecord.recordId);
    assert.equal((await h.liveEntries()).ref.generation, liveBefore.ref.generation + 1);
    // Exactly one of reviewRecord / confirmCommand.
    const both = await h.api('POST', '/commands', { kind: 'publish-reviewed', idempotencyKey: h.key('pub'), actor: h.actor('publish-reviewed', [A]), pages: [A], confirmCommand: confirm.json.commandId, reviewRecord: confirmed.reviewRecord.recordId });
    assert.equal(both.status, 400);
  });

  test('(j) concurrent confirmations: one command (and one record) per idempotency key; stale targets fail; no deadlock', async () => {
    const t1 = (await h.update([B])).reviewTarget;
    const t2 = (await h.update([A, B])).reviewTarget;
    const current = (await h.update([A])).reviewTarget;
    const k = (n) => `conc-${Date.now()}-${n}`;
    const keys = [k(1), k(1), k(2), k(2), k(3)];
    const started = performance.now();
    const results = await Promise.all([
      ...keys.map((key) => h.postConfirm(current.targetId, [A], [], key)),
      h.postConfirm(t1.targetId, [B], [], k(4)),
      h.postConfirm(t2.targetId, [A, B], [], k(5)),
      h.postConfirm(current.targetId, [A], [], k(6)),
    ]);
    const acceptMs = performance.now() - started;
    for (const r of results) assert.ok(r.status === 202 || r.status === 200, r.text);
    assert.equal(results[0].json.commandId, results[1].json.commandId, 'same key → same command');
    assert.equal(results[2].json.commandId, results[3].json.commandId);
    const ids = [...new Set(results.map((r) => r.json.commandId))];
    assert.equal(ids.length, 6, 'one command per idempotency key');
    assert.ok(acceptMs < 2000, `8 concurrent confirmations accepted in ${acceptMs.toFixed(0)} ms`);
    const finished = await Promise.all(ids.map((id) => h.waitCommand(id, 60_000)));
    const byId = new Map(finished.map((c) => [c.commandId, c]));
    const stale = [results[5], results[6]].map((r) => byId.get(r.json.commandId));
    for (const c of stale) {
      assert.equal(c.state, 'failed');
      assert.equal(c.error.code, 'PREVIEW_CHANGED');
      assert.equal(c.reviewRecord, null);
    }
    const ok = [results[0], results[2], results[4], results[7]].map((r) => byId.get(r.json.commandId));
    for (const c of ok) assert.equal(c.state, 'succeeded', JSON.stringify(c.error));
    assert.equal(new Set(ok.map((c) => c.reviewRecord.recordId)).size, 4, 'exactly one review record per logical confirmation');
    // A replay after completion returns the same command and record.
    const replay = await h.postConfirm(current.targetId, [A], [], keys[0]);
    assert.equal(replay.status, 200);
    assert.equal(replay.json.commandId, results[0].json.commandId);
    assert.ok(performance.now() - started < 60_000);
  });

  test('(k) the client drops the connection right after sending: the command is persisted and runs; a replay returns it', async () => {
    const key = h.key('drop');
    const body = JSON.stringify({ kind: 'update-preview', idempotencyKey: key, actor: h.actor('update-preview', [B]), pages: [B] });
    const url = new URL(`${h.service.origin}/integration/v1/connections/ultra/commands`);
    await new Promise((resolve) => {
      const req = http.request({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { authorization: `Bearer ${SERVICE_TOKEN}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } });
      req.on('error', () => {});
      req.end(body, () => {
        req.destroy(); // gone before reading any answer
        resolve();
      });
    });
    let replay;
    for (let i = 0; i < 50; i += 1) {
      replay = await h.api('POST', '/commands', JSON.parse(body));
      if (replay.status === 200) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(replay.status, 200, `the dropped request was persisted (replay: ${replay.text})`);
    assert.equal(replay.json.replayed, true);
    const done = await h.waitCommand(replay.json.commandId);
    assert.equal(done.state, 'preview-ready', JSON.stringify(done.error));
  });

  test('(l) a hanging freshness endpoint is bounded by its timeout → CANNOT_VERIFY', async () => {
    const { target } = await h.reviewed([A]);
    h.fresh.hang = true;
    try {
      const started = performance.now();
      const posted = await h.postConfirm(target.targetId, [A]);
      assert.equal(posted.status, 202);
      const cmd = await h.waitCommand(posted.json.commandId, 20_000);
      const took = performance.now() - started;
      assert.equal(cmd.state, 'failed');
      assert.equal(cmd.error.code, 'CANNOT_VERIFY');
      assert.ok(took < 8000, `bounded: ${took.toFixed(0)} ms with a 2 s request timeout`);
      assert.ok(h.fresh.held.length >= 1, 'the endpoint really hung');
    } finally {
      unblock();
    }
  });
});
