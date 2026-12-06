// Storage checks (src/operations/storage-move/target-check.ts, src/core/sites/storage/) when things go wrong:
// a provider that echoes the key back in its error code, text and headers; a test write that was stored
// but whose answer was lost; a site whose key variables are not set, through the admin's runtime; and
// this site's own earlier copy, accepted only when a move of it is recorded.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { adminRuntime } from '../../dist/admin/code-rollout.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { probeStorage } from '../../dist/operations/storage-move/target-check.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { storageTarget } from '../../dist/sites/storage-config.js';
import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket, localStoreConfig } from '../store/helpers.js';

const stepOf = (answer, id) => answer.steps.find((step) => step.id === id);

/** A loopback S3 stand-in: `answer(req, body)` gives { status, body, headers } or 'forward' / 'drop'. */
async function standIn(answer) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const decision = answer(req, body);
    if (decision === 'forward' || decision === 'drop') return forward(req, body, res, decision === 'drop');
    res.writeHead(decision.status, { 'content-type': 'application/xml', ...(decision.headers ?? {}) });
    res.end(decision.body ?? '');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { endpoint: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

/** Sends the request on to the local SeaweedFS; `drop`: then cuts the connection instead of answering. */
function forward(req, body, res, drop) {
  const options = { host: '127.0.0.1', port: 8333, method: req.method, path: req.url, headers: req.headers };
  const upstream = http.request(options, (answer) => {
    if (drop) {
      answer.resume();
      answer.on('end', () => res.socket?.destroy());
      return;
    }
    res.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(res);
  });
  upstream.end(body);
}

const roots = [];
after(() => {
  closeLocalStores();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A project with one site on a local folder, and an owner's caller whose log lines are kept. */
async function ownerOf() {
  const storage = mkdtempSync(path.join(os.tmpdir(), 'foliwake-e1-faults-'));
  roots.push(storage);
  const project = await makeProject({ ids: ['a'], endpoint: pathToFileURL(storage).href });
  roots.push(project.root);
  await ensureBucket(openStore(project.site('a').store), { create: true });
  const logs = [];
  const cli = createCliRuntime({ configFile: project.file, contentFolder: null, debug: false });
  const runtime = { ...cli, logDetail: (line) => logs.push(line) };
  return { owner: createOperatorCaller(runtime), runtime, logs, project };
}

const target = (endpoint, bucket, keyIdEnv, secretEnv) => ({
  kind: 'other',
  endpoint,
  region: 'us-east-1',
  bucket,
  keyIdEnv,
  secretEnv,
});

describe('a provider that echoes the key back', () => {
  const KEY_ID = 'EchoKeyId0123456789';
  const SECRET = 'EchoSecretSentinel0123456789';
  after(() => {
    delete process.env.E1_ECHO_KEY_ID;
    delete process.env.E1_ECHO_SECRET;
  });

  /** Lists and reads like an empty bucket; refuses writes and deletes, echoing the key everywhere. */
  function echoing(req) {
    const url = new URL(req.url, 'http://stand-in');
    const keyId = /Credential=([^/]+)\//.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const refusal = (code) => ({
      status: 403,
      body: `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${SECRET} ${keyId}</Message></Error>`,
      headers: { 'x-amz-echo': `${keyId} ${SECRET}` },
    });
    if (req.method === 'PUT') return refusal(SECRET);
    if (req.method === 'DELETE') return refusal(keyId);
    if (url.searchParams.get('list-type') === '2') {
      return { status: 200, body: '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>' };
    }
    if (req.method === 'HEAD' && url.pathname === '/echo-bucket') return { status: 200 };
    return { status: 404, body: '<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>' };
  }

  test('neither the answer nor the log holds the key: only known codes pass, the log has fixed lines', async () => {
    process.env.E1_ECHO_KEY_ID = KEY_ID;
    process.env.E1_ECHO_SECRET = SECRET;
    const provider = await standIn(echoing);
    const { owner, runtime, logs } = await ownerOf();
    try {
      const check = await owner.sites.checkStorageTarget({
        site: 'a',
        target: target(provider.endpoint, 'echo-bucket', 'E1_ECHO_KEY_ID', 'E1_ECHO_SECRET'),
      });
      assert.equal(check.ok, false);
      assert.deepEqual(stepOf(check, 'write').provider, { status: 403, code: null });
      const text = JSON.stringify(check) + logs.join('\n');
      assert.ok(logs.length > 0, 'the failure is logged');
      for (const value of [KEY_ID, SECRET]) assert.equal(text.includes(value), false, 'a key value leaked');
    } finally {
      provider.close();
      await closeCore(runtime);
    }
  });
});

describe("the admin's runtime: a site whose key variables are not set", () => {
  test('the summary says which are missing and the check stops at "env", instead of a refusal', async () => {
    const project = await makeProject({ ids: ['m'] });
    roots.push(project.root);
    const raw = JSON.parse(await readFile(project.file, 'utf8'));
    raw.sites[0].storage = { ...raw.sites[0].storage, accessKeyEnv: 'E1_UNSET_ID', secretKeyEnv: 'E1_UNSET_SECRET' };
    await writeFile(project.file, JSON.stringify(raw, null, 2));
    const sites = async () => [...(await loadProjectConfig({ file: project.file })).sites.values()];
    const runtime = adminRuntime(sites, { configFile: project.file });
    try {
      const owner = createOperatorCaller(runtime);
      const summary = await owner.sites.storageSummary({ site: 'm' });
      assert.deepEqual(summary.keys, { keyId: 'missing', secret: 'missing' });
      assert.equal(summary.keyIdEnv, 'E1_UNSET_ID');
      const check = await owner.sites.checkStorage({ site: 'm' });
      assert.deepEqual([stepOf(check, 'env').ok, stepOf(check, 'env').variable], [false, 'keyIdEnv']);
      assert.ok(check.steps.slice(1).every((step) => step.ok === null));
    } finally {
      await closeCore(runtime);
    }
  });
});

describe('a local target whose storage folder is not there yet', () => {
  const subjectAt = (folder) => {
    const store = { endpoint: pathToFileURL(folder).href, bucket: 'site-a', region: 'us-east-1' };
    const filled = { ...store, accessKeyId: '', secretAccessKey: '' };
    return { siteId: 'a', kind: 'local', store: filled, storageTarget: storageTarget(store), missing: [] };
  };

  test('passes when the nearest existing folder may be written, and makes nothing', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-e1-home-'));
    roots.push(dir);
    const home = path.join(dir, 'data', 'storage');
    const report = await probeStorage(subjectAt(home), { mode: 'target', neededBytes: 0 });
    assert.equal(stepOf(report, 'reach').ok, true, JSON.stringify(report.steps));
    assert.equal(report.ok, true);
    assert.equal(existsSync(path.join(dir, 'data')), false, 'no folder is made by the check');
  });

  test('fails when the nearest existing entry is a file', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-e1-home-'));
    roots.push(dir);
    writeFileSync(path.join(dir, 'data'), 'not a folder');
    const report = await probeStorage(subjectAt(path.join(dir, 'data', 'storage')), { mode: 'target' });
    assert.equal(stepOf(report, 'reach').ok, false);
  });
});

describe("this site's own earlier copy", () => {
  test('is gone on from only when a move of it is recorded (the hook a move gives)', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-e1-own-'));
    roots.push(dir);
    const endpoint = pathToFileURL(dir).href;
    const store = { endpoint, bucket: 'copy', region: 'us-east-1', accessKeyId: '', secretAccessKey: '' };
    const target = storageTarget(store);
    const bucket = openStore(store);
    await ensureBucket(bucket, { create: true });
    const binding = { schema: 'site-binding/1', site: 'a', storage_target: target, created_at: '', adopted: false };
    await bucket.putCreateOnly('site.json', Buffer.from(JSON.stringify(binding)), 'application/json');
    await bucket.putCreateOnly('blobs/partial', Buffer.from('copied before a stop'));
    const subject = { siteId: 'a', kind: 'local', store, storageTarget: target, missing: [] };
    const refused = await probeStorage(subject, { mode: 'target', neededBytes: 0 });
    assert.equal(stepOf(refused, 'empty').code, 'STORAGE_TARGET_NOT_EMPTY');
    assert.equal(refused.own, false);
    const seen = [];
    const recorded = async (record) => (seen.push(record.site), true);
    const accepted = await probeStorage(subject, { mode: 'target', neededBytes: 0, ownCopyRecorded: recorded });
    assert.equal(accepted.ok, true, JSON.stringify(accepted.steps));
    assert.equal(accepted.own, true);
    assert.deepEqual(seen, ['a']);
  });
});

// ---------------------------------------------------------------- with the local SeaweedFS

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(
  () => true,
  () => false,
);
const skip =
  process.env.FOLIWAKE_SKIP_STORE === '1' || process.env.FOLIWAKE_S3_ENDPOINT || !reachable
    ? 'local SeaweedFS not reachable, FOLIWAKE_SKIP_STORE=1, or FOLIWAKE_S3_ENDPOINT set'
    : false;

describe('a test write whose answer is lost', { skip }, () => {
  const seaweed = localStoreConfig();
  const bucket = `foliwake-test-e1-lost-${Date.now().toString(16)}`;
  after(async () => {
    await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
    delete process.env.E1_LOST_KEY_ID;
    delete process.env.E1_LOST_SECRET;
  });

  test('is deleted all the same; nothing is left behind', async () => {
    process.env.E1_LOST_KEY_ID = seaweed.accessKeyId;
    process.env.E1_LOST_SECRET = seaweed.secretAccessKey;
    await ensureBucket(openStore({ ...seaweed, bucket }), { create: true });
    let dropped = false;
    const lossy = await standIn((req) => {
      const write = req.method === 'PUT' && req.url.includes('/_probe/move-') && req.url.endsWith('/write-check');
      if (!write || dropped) return 'forward';
      dropped = true;
      return 'drop';
    });
    const { owner, runtime } = await ownerOf();
    try {
      const check = await owner.sites.checkStorageTarget({
        site: 'a',
        target: target(lossy.endpoint, bucket, 'E1_LOST_KEY_ID', 'E1_LOST_SECRET'),
      });
      assert.ok(dropped, 'the first test write was stored and its answer lost');
      assert.equal(stepOf(check, 'write').ok, false);
      assert.equal(check.leftover, undefined, 'no test file is left');
      const left = await bucketAdmin({ ...seaweed, bucket }).count('_probe/');
      assert.equal(left.objects, 0, 'the stored test write was deleted');
    } finally {
      lossy.close();
      await closeCore(runtime);
    }
  });
});
