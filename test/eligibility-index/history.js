// A synthetic committed history in a memory store, written through the publisher's own eligibility step
// (dist/publish/eligibility-step.js): each `commit` plans and uploads the index of a new site release from the
// release its `parent` names, exactly as a writer does, then stores the release. `legacy` releases are those
// of an older publisher (no field). A tampering wrapper hides or replaces objects to damage an index.
import { createMemoryStore } from '../../dist/store/memory.js';
import { eligibilitySteps } from '../../dist/publish/eligibility-step.js';
import { forEachBounded } from '../../dist/shared/bounded.js';

import { SITE } from './helpers.js';
import { getJson, newSrId, putContent, putSiteRelease, siteRelease } from './store-helpers.js';

/** A store whose objects can be hidden (missing) or replaced (other bytes), like damage in a real bucket. */
export function tamperable(base = createMemoryStore()) {
  const hidden = new Set();
  const replaced = new Map();
  const tampered = (key) => hidden.has(key) || replaced.has(key);
  const bytesOf = (key) => replaced.get(key);
  return {
    kind: base.kind,
    log: base.log,
    keys: () => base.keys(),
    hide: (key) => hidden.add(key),
    replace: (key, bytes) => replaced.set(key, Buffer.from(bytes)),
    reads: [],
    async get(key) {
      this.reads.push(key);
      if (hidden.has(key)) return { status: 'missing' };
      if (replaced.has(key)) return { status: 'ok', body: bytesOf(key), token: '"t"', contentType: null };
      return base.get(key);
    },
    async getStream(key, options) {
      if (hidden.has(key)) return { status: 'missing' };
      if (!replaced.has(key)) return base.getStream(key, options);
      const bytes = bytesOf(key);
      const stream = new ReadableStream({ start: (controller) => (controller.enqueue(bytes), controller.close()) });
      return { status: 'ok', stream, size: bytes.byteLength, token: null, contentRange: null, contentType: null };
    },
    async head(key) {
      if (hidden.has(key)) return { status: 'missing' };
      if (replaced.has(key)) return { status: 'ok', size: bytesOf(key).byteLength, contentType: null };
      return base.head(key);
    },
    async putCreateOnly(key, bytes, contentType) {
      if (replaced.has(key)) return { status: 'exists' };
      if (hidden.has(key)) hidden.delete(key); // a repair upload makes it readable again
      return tampered(key) ? { status: 'exists' } : base.putCreateOnly(key, bytes, contentType);
    },
    putIfMatch: (...args) => base.putIfMatch(...args),
  };
}

/** A store whose reads of keys `match` selects take 40 s of `clock` once `clock.armed` is set. */
export function slowOn(base, clock, match) {
  const late = (key) => {
    if (clock.armed && match(key)) clock.now += 40_000;
  };
  return {
    ...base,
    kind: base.kind,
    log: base.log,
    keys: () => base.keys(),
    get: async (key) => base.get(key).finally(() => late(key)),
    getStream: async (key, options) => base.getStream(key, options).finally(() => late(key)),
    head: (key) => base.head(key),
    putCreateOnly: (...args) => base.putCreateOnly(...args),
    putIfMatch: (...args) => base.putIfMatch(...args),
  };
}

/** The publisher's eligibility step over `store`, with a record reader and a clock. */
export function stepOver(store, { bounds, nowMs = () => Date.now(), site = SITE } = {}) {
  const readRecord = async (_kind, key) => getJson(store, key);
  const core = { store, site, nowMs, readRecord };
  const forEach = (items, fn) => forEachBounded(items, 4, fn);
  return eligibilitySteps(core, forEach, bounds);
}

/** A history of one channel whose releases are written through the step. */
export function history(store, channel, options = {}) {
  const { attachEligibility } = stepOver(store, options);
  const releases = [];

  async function parentOf(id) {
    if (id === null) return null;
    const prefix = channel === 'preview' ? 'preview/' : '';
    return { id, record: await getJson(store, `${prefix}site-releases/${id}.json`) };
  }

  /**
   * Writes a new release on `parent` (default: the last one). `commit: false` plans and uploads its index but
   * stores no release: an attempt that lost its CAS, whose pieces are orphans.
   */
  async function commit({ media = [], code, kind, extra, legacy = false, parent, commit: store_ = true } = {}) {
    const parentId = parent === undefined ? (releases.at(-1)?.id ?? null) : parent;
    const content = await putContent(store, channel, media);
    const codeRelease = code ?? releases.at(-1)?.record.code_release;
    const record = siteRelease({ parent: parentId, content: content.id, code: codeRelease, kind, extra });
    const intent = {};
    if (!legacy)
      await attachEligibility(intent, record, { channel, parent: await parentOf(parentId), entries: content.entries });
    const id = newSrId();
    if (!store_) return { id: null, record, intent };
    await putSiteRelease(store, channel, id, record);
    releases.push({ id, record, media });
    return { id, record, intent };
  }

  return { commit, releases, head: () => releases.at(-1)?.id ?? null };
}
