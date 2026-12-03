// One benchmark repetition (runs in its own fresh Node process, so its first request is a
// genuinely cold connection). Request patterns mirror what Foliwake does (see the W7 report,
// "What the scenarios model"):
//
//   cold     first request of the process vs the immediately following one
//   setup    seeding this repetition's fixture objects (reported separately, never steady state)
//   probe    the engine's real capability probe (checkStoreCapabilities) and conditional-write
//            compatibility checks on isolated keys (reported separately)
//   steady   tiny refs/records, sequential dependency chains, CAS, the opening request pattern,
//            media create / reuse / verify at bounded concurrency, same-key races, idle reconnect
//
// All store traffic goes through the engine's own S3 adapter (dist/store/s3.js) with an
// instrumented fetch; nothing here edits or bypasses src/store/*.
import { createHash, randomBytes } from 'node:crypto';

import { createMeter, runLimited, summarizeWindow } from './instrument.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Object sizes used by the scenarios (bytes). Media sizes are assumptions, see the report. */
export const SIZES = Object.freeze({
  ref: 215, // hosted refs/live.json as observed
  binding: 300,
  marker: 120,
  record: 2048,
  recordLarge: 16384,
  contentRelease: 4096,
  // 4 images × variants at 480/960/1600 px (JPEG q80 assumptions) + 4 originals.
  media: [48 * 1024, 128 * 1024, 320 * 1024, 1536 * 1024],
});

export function mediaSet(count = 16) {
  return Array.from({ length: count }, (_, i) => SIZES.media[i % SIZES.media.length]);
}

const json = (size, label) => {
  const head = `{"label":"${label}","pad":"`;
  const tail = '"}';
  return Buffer.from(head + 'x'.repeat(Math.max(0, size - head.length - tail.length)) + tail);
};

/**
 * Runs one repetition. `deps` = { createS3Store, createPrefixedStore, ensureBucket,
 * checkStoreCapabilities, putImmutable } from the engine's dist build.
 */
export async function runRepetition(deps, { config, endpoint, prefix, coldKey, options }) {
  const { seq = 20, concurrency = [1, 4, 8, 16], mediaCount = 16, idleMs = 5000, skip = [] } = options;
  const meter = createMeter();
  const w0 = deps.createStoreMetrics ? deps.createStoreMetrics() : null;
  const s3 = deps.createS3Store({ ...config, endpoint: endpoint ?? config.endpoint, fetch: meter.fetch, ...(w0 ? { metrics: w0 } : {}) });
  const root = meter.wrapStore(s3); // unprefixed view (for the shared cold key)
  const store = meter.wrapStore(deps.createPrefixedStore(s3, prefix));
  const windows = [];
  const enabled = (label) => !skip.some((s) => label.startsWith(s));

  async function measure(group, label, fn) {
    if (!enabled(label)) return undefined;
    w0?.reset();
    const w = meter.open(label);
    let result;
    let error = null;
    try {
      result = await fn();
    } catch (e) {
      error = `${e?.kind ?? e?.name ?? 'Error'}`;
    }
    meter.close();
    const snap = w0?.snapshot();
    // W0 collector totals for the same window (null when the tree has no src/store/metrics.ts).
    const w0Counts = snap ? { logical: snap.logical.count, physical: snap.physical.count, retries: snap.retries, throttled: snap.throttled, backoffMs: Math.round(snap.backoffMs), up: snap.bytes.up, down: snap.bytes.down } : null;
    windows.push({ group, ...summarizeWindow(w), w0: w0Counts, error, opMs: w.ops.map((o) => o.ms), attemptMs: w.attempts.map((a) => a.ms), result: result?.report ?? undefined });
    return result;
  }

  // ---- cold: first request of this process, then the same request on the warm connection.
  await measure('cold', 'cold-first-get-ref', () => root.get(coldKey));
  await measure('cold', 'warm-second-get-ref', () => root.get(coldKey));

  // ---- setup: fixture objects for this repetition (not steady state).
  const refKey = 'refs/live.json';
  const fixtures = {
    [refKey]: json(SIZES.ref, 'ref'),
    'site/binding.json': json(SIZES.binding, 'binding'),
    'record-2k.json': json(SIZES.record, 'record'),
    'record-16k.json': json(SIZES.recordLarge, 'record-large'),
  };
  for (const ch of ['live', 'preview']) {
    fixtures[`${ch}/transition.json`] = json(SIZES.marker, `${ch}-marker`);
    fixtures[`${ch}/ref.json`] = json(SIZES.ref, `${ch}-ref`);
    fixtures[`${ch}/site-release.json`] = json(SIZES.record, `${ch}-site`);
    fixtures[`${ch}/content-release.json`] = json(SIZES.contentRelease, `${ch}-content`);
    fixtures[`${ch}/provenance.json`] = json(SIZES.record, `${ch}-prov`);
  }
  for (let i = 0; i < 16; i++) fixtures[`records/r${i}.json`] = json(SIZES.record, `r${i}`);
  const media = mediaSet(mediaCount).map((size, i) => ({ key: `media/m${i}.bin`, bytes: randomBytes(size) }));
  let refToken = null;
  await measure('setup', 'setup-seed-fixtures', async () => {
    await runLimited(Object.entries(fixtures), 8, async ([key, bytes]) => {
      const r = await store.putCreateOnly(key, bytes, 'application/json');
      if (key === refKey) refToken = r.token;
    });
    await runLimited(media, 8, ({ key, bytes }) => deps.putImmutable(store, key, bytes, 'application/octet-stream'));
  });

  // ---- probe: the engine's real capability probe, then explicit compatibility checks.
  const probe = await measure('probe', 'probe-capabilities', async () => {
    const report = await deps.checkStoreCapabilities(store);
    return { report: { ok: report.ok, failures: report.failures.length } };
  });
  void probe;
  await measure('probe', 'compat-checks', async () => {
    const checks = {};
    const big = json(256 * 1024, 'compressible'); // compressible: catches weak (W/) ETags on compressed responses
    const created = await store.putCreateOnly('compat/big.json', big, 'application/json');
    checks.createOnlyCreated = created.status === 'created';
    const again = await store.putCreateOnly('compat/big.json', big, 'application/json');
    checks.createOnlyRejectsExisting = again.status === 'exists';
    const got = await store.get('compat/big.json');
    checks.readAfterWriteBytes = got.status === 'ok' && got.body.equals(big);
    checks.strongEtagLargeJson = got.status === 'ok' && !got.token.startsWith('W/');
    checks.getTokenEqualsPutToken = got.status === 'ok' && got.token === created.token;
    const cas = got.status === 'ok' ? await store.putIfMatch('compat/big.json', json(256 * 1024, 'compressible-2'), got.token) : { status: 'skipped' };
    checks.casWithReadTokenOk = cas.status === 'ok';
    const stale = got.status === 'ok' ? await store.putIfMatch('compat/big.json', big, got.token) : { status: 'skipped' };
    checks.casStaleTokenRejected = stale.status === 'precondition_failed';
    const absent = await store.putIfMatch('compat/absent.json', big, '"nope"');
    checks.casAbsentKeyNotCreated = (absent.status === 'missing' || absent.status === 'precondition_failed') && (await store.get('compat/absent.json')).status === 'missing';
    const m = await store.get(media[media.length - 1].key);
    checks.strongEtagMedia = m.status === 'ok' && !m.token.startsWith('W/');
    checks.mediaShaMatches = m.status === 'ok' && sha(m.body) === sha(media[media.length - 1].bytes);
    return { report: checks };
  });

  // ---- steady state.
  const seqGet = (label, key) => measure('steady', label, async () => {
    for (let i = 0; i < seq; i++) await store.get(key);
  });
  await seqGet('tiny-get-seq', refKey);
  await seqGet('record-2k-get-seq', 'record-2k.json');
  await seqGet('record-16k-get-seq', 'record-16k.json');
  await measure('steady', 'tiny-put-create-seq', async () => {
    for (let i = 0; i < seq; i++) await store.putCreateOnly(`seq-create/${i}.json`, json(SIZES.record, `c${i}`), 'application/json');
  });
  await measure('steady', 'cas-ref-seq', async () => {
    let token = refToken;
    for (let i = 0; i < seq && token; i++) {
      const r = await store.putIfMatch(refKey, json(SIZES.ref, `ref-${i}`), token);
      token = r.status === 'ok' ? r.token : null;
    }
  });

  // Provenance-style dependency chain: each GET is issued only after the previous one returned.
  const chain = async (ch) => {
    for (const name of ['transition', 'ref', 'site-release', 'content-release', 'provenance']) await store.get(`${ch}/${name}.json`);
  };
  const binding = async () => {
    await store.get('site/binding.json');
    await store.get(refKey);
  };
  await measure('steady', 'chain-2x5-sequential', async () => {
    await chain('live');
    await chain('preview');
  });
  await measure('steady', 'chain-2x5-parallel-channels', () => Promise.all([chain('live'), chain('preview')]));

  // The request pattern before a publisher operation exists (Sol's investigation §"What happens
  // before requested"): HEAD bucket, binding check twice, both provenance chains, capability probe.
  // Order as in runContentOperation: provenance (live then preview), createSiteContext's HEAD,
  // checkBinding, the probe, then openPublisher's second binding check.
  await measure('steady', 'opening-current-pattern', async () => {
    await chain('live');
    await chain('preview');
    await deps.ensureBucket(s3, { create: false });
    await binding();
    const report = await deps.checkStoreCapabilities(store);
    await binding();
    return { report: { ok: report.ok } };
  });
  // What-if (W1+W2 shape): probe result reused, one binding check, channels in parallel.
  await measure('steady', 'opening-reduced-pattern', async () => {
    await Promise.all([chain('live'), chain('preview')]);
    await deps.ensureBucket(s3, { create: false });
    await binding();
  });

  for (const c of concurrency) {
    await measure('steady', `tiny-get-c${c}`, () => runLimited([...Array(16).keys()], c, (i) => store.get(`records/r${i}.json`)));
  }
  for (const c of concurrency) {
    const fresh = media.map(({ bytes }, i) => ({ key: `media-new-c${c}/m${i}.bin`, bytes: Buffer.from(randomBytes(bytes.length)) }));
    await measure('steady', `media-put-new-c${c}`, () => runLimited(fresh, c, ({ key, bytes }) => deps.putImmutable(store, key, bytes, 'application/octet-stream')));
  }
  for (const c of concurrency) {
    await measure('steady', `media-put-existing-c${c}`, () => runLimited(media, c, ({ key, bytes }) => deps.putImmutable(store, key, bytes, 'application/octet-stream')));
  }
  for (const c of concurrency) {
    await measure('steady', `media-verify-get-c${c}`, () =>
      runLimited(media, c, async ({ key, bytes }) => {
        const got = await store.get(key);
        if (got.status !== 'ok' || sha(got.body) !== sha(bytes)) throw new Error('verify mismatch');
      }));
  }

  // The probe's same-key races in isolation (where 429 throttling would bite).
  await measure('steady', 'same-key-race-5', async () => {
    await Promise.allSettled(Array.from({ length: 5 }, (_, i) => store.putCreateOnly('race/one.json', json(SIZES.ref, `race${i}`))));
    const cur = await store.get('race/one.json');
    if (cur.status === 'ok') await Promise.allSettled(Array.from({ length: 5 }, (_, i) => store.putIfMatch('race/one.json', json(SIZES.ref, `cas${i}`), cur.token)));
  });

  // Idle reconnect: does a request after `idleMs` idle reuse the socket?
  if (enabled('idle-reconnect')) {
    await sleep(idleMs);
    await measure('steady', 'idle-reconnect-get-ref', () => store.get(refKey));
  }

  meter.dispose();
  return { windows };
}
