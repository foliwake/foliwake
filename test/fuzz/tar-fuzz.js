// Structured mutation fuzzer for the archive parser (GA-6; tar parser
// evaluation §5.2, §5.4, §5.5). Test-only.
//
// A seeded model builds small archives (ustar/GNU headers, pax x/g records,
// GNU L/K, files, dirs, links), applies typed mutations (size fields,
// typeflags, pax record lengths/duplicates/NUL/non-UTF-8/missing '=', extra
// x/g/L headers, zero blocks, end-marker damage, truncation, concatenation,
// bit flips, bad checksums), then checks the properties of §5.5 on every
// input: termination within a time bound, exactly one documented outcome,
// the sink contract, usable paths only, no sink left open after a refusal.
// Optionally every accepted input is compared with the Python tarfile
// oracle (one python3 process per batch).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { canonicalPath, parseTar, DEFAULT_TAR_LIMITS } from '../../dist/sources/acquisition/tar.js';
import { checksum, chunks, end, header, pad, paxRecord, prng } from '../acquisition/tarbuild.js';

const OUTCOMES = new Set(['SOURCE_INVALID_OUTPUT', 'SOURCE_LIMIT_EXCEEDED', 'SOURCE_CANCELLED']);

// ---------------------------------------------------------------- model

function randomName(r) {
  const parts = ['top', 'docs', 'a', 'b.md', 'img.png', 'x'.repeat(1 + r.int(140)), 'été', '..', '.', '', 'c\\d', '/abs', 'n\u0001'];
  const depth = 1 + r.int(3);
  const segs = [];
  for (let i = 0; i < depth; i += 1) segs.push(r.next() < 0.85 ? r.pick(parts.slice(0, 7)) : r.pick(parts));
  return segs.join('/');
}

function model(r) {
  const items = [];
  if (r.next() < 0.7) items.push({ t: 'g', records: [['comment', 'f'.repeat(40)]] });
  const n = 1 + r.int(6);
  for (let i = 0; i < n; i += 1) {
    const roll = r.next();
    const name = randomName(r);
    if (roll < 0.5) items.push({ t: '0', name, data: Buffer.alloc(r.int(2000), 97 + r.int(26)) });
    else if (roll < 0.6) items.push({ t: '5', name: `${name}/`, data: Buffer.alloc(0) });
    else if (roll < 0.7) items.push({ t: '2', name, link: randomName(r), data: Buffer.alloc(0) });
    else if (roll < 0.8) items.push({ t: 'x', records: [['path', randomName(r)]] }, { t: '0', name, data: Buffer.alloc(r.int(600), 1) });
    else if (roll < 0.9) items.push({ t: 'L', long: `top/${'L'.repeat(100 + r.int(200))}` }, { t: '0', name: 'short', data: Buffer.from('long') });
    else items.push({ t: '1', name, link: randomName(r), data: Buffer.alloc(0) });
  }
  return items;
}

function serialize(items) {
  const out = [];
  for (const it of items) {
    if (it.t === 'g' || it.t === 'x') {
      const data = it.rawPax ?? Buffer.concat(it.records.map(([k, v]) => paxRecord(k, v)));
      out.push(header({ name: it.t === 'g' ? 'pax_global_header' : 'PaxHeader', size: data.length, type: it.t, badChecksum: it.bad }), data, pad(data.length));
    } else if (it.t === 'L') {
      const data = Buffer.concat([Buffer.from(it.long), Buffer.alloc(1)]);
      out.push(header({ name: '././@LongLink', size: data.length, type: 'L', badChecksum: it.bad }), data, pad(data.length));
    } else if (it.t === 'raw') out.push(it.bytes);
    else {
      const size = it.size ?? it.data.length;
      const h = header({ name: it.name, size, type: it.typeflag ?? it.t, linkname: it.link, rawSize: it.rawSize, badChecksum: it.bad, gnu: it.gnu });
      out.push(h, it.data, pad(it.data.length));
    }
  }
  return out;
}

const MUTATIONS = [
  'size',
  'typeflag',
  'paxLength',
  'paxDuplicate',
  'paxNul',
  'paxNonUtf8',
  'paxNoEquals',
  'extraX',
  'extraG',
  'LthenX',
  'zeroBlockMiddle',
  'singleEnd',
  'afterEnd',
  'truncate512',
  'truncateRandom',
  'concat',
  'bitflip',
  'badChecksum',
  'globalPath',
  'sparse',
];

function mutate(r, items) {
  const applied = [];
  const files = () => items.filter((i) => i.t === '0' || i.t === '5' || i.t === '1' || i.t === '2');
  const paxes = () => items.filter((i) => i.t === 'x' || i.t === 'g');
  let tail = { end: true, after: null, truncate: null, concat: null, flips: 0 };
  const k = 1 + r.int(3);
  for (let i = 0; i < k; i += 1) {
    const m = r.pick(MUTATIONS);
    applied.push(m);
    const f = r.pick(files());
    const p = r.pick(paxes());
    switch (m) {
      case 'size':
        if (!f) break;
        {
          const choice = r.int(6);
          if (choice === 0) f.size = f.data.length + 1;
          else if (choice === 1) f.size = Math.max(0, f.data.length - 1);
          else if (choice === 2) f.size = 2 ** 33;
          else if (choice === 3) {
            f.rawSize = Buffer.alloc(12, 0);
            f.rawSize[0] = 0x80;
            f.rawSize.writeUInt32BE(0x200000, 4);
          } else if (choice === 4) f.rawSize = Buffer.alloc(12, 0xff);
          else f.rawSize = Buffer.from('12abc\0\0\0\0\0\0\0');
        }
        break;
      case 'typeflag':
        if (f) f.typeflag = String.fromCharCode(r.int(256));
        break;
      case 'paxLength':
        if (p) {
          const data = Buffer.concat(p.records.map(([a, b]) => paxRecord(a, b)));
          const sp = data.indexOf(0x20);
          const len = Number(data.subarray(0, sp).toString()) + r.pick([-2, -1, 1, 2, 50]);
          p.rawPax = Buffer.concat([Buffer.from(String(Math.max(0, len))), data.subarray(sp)]);
        }
        break;
      case 'paxDuplicate':
        if (p) p.records.push(p.records[0]);
        break;
      case 'paxNul':
        if (p) p.records.push(['path', 'a\0b']);
        break;
      case 'paxNonUtf8':
        if (p) p.rawPax = Buffer.concat([paxRecord('path', Buffer.from([0x61, 0xff, 0x62]))]);
        break;
      case 'paxNoEquals':
        if (p) p.rawPax = Buffer.from('10 noequal\n');
        break;
      case 'extraX':
        items.splice(r.int(items.length + 1), 0, { t: 'x', records: [['path', 'p']] });
        break;
      case 'extraG':
        items.splice(r.int(items.length + 1), 0, { t: 'g', records: [['comment', 'x']] });
        break;
      case 'LthenX':
        items.splice(r.int(items.length + 1), 0, { t: 'L', long: 'top/from-long' }, { t: 'x', records: [['path', 'top/from-pax'], ['size', String(r.int(3000))]] });
        break;
      case 'zeroBlockMiddle':
        items.splice(r.int(items.length + 1), 0, { t: 'raw', bytes: Buffer.alloc(512) });
        break;
      case 'singleEnd':
        tail.end = false;
        tail.after = Buffer.alloc(512);
        break;
      case 'afterEnd':
        tail.after = r.next() < 0.5 ? Buffer.alloc(r.int(4096)) : Buffer.from('garbage-after-end');
        break;
      case 'truncate512':
        tail.truncate = '512';
        break;
      case 'truncateRandom':
        tail.truncate = 'random';
        break;
      case 'concat':
        tail.concat = Buffer.concat([...serialize(model(r)), end()]);
        break;
      case 'bitflip':
        tail.flips += 1 + r.int(4);
        break;
      case 'badChecksum':
        if (f) f.bad = true;
        break;
      case 'globalPath':
        items.unshift({ t: 'g', records: [['path', 'evil']] });
        break;
      case 'sparse':
        if (f) f.typeflag = 'S';
        break;
      default:
        break;
    }
  }
  let bytes = Buffer.concat([...serialize(items), ...(tail.end ? [end()] : []), ...(tail.after ? [tail.after] : []), ...(tail.concat ? [tail.concat] : [])]);
  if (tail.truncate === '512') bytes = bytes.subarray(0, 512 * r.int(Math.max(1, Math.floor(bytes.length / 512))));
  else if (tail.truncate === 'random') bytes = bytes.subarray(0, r.int(bytes.length));
  if (tail.flips) {
    bytes = Buffer.from(bytes);
    for (let i = 0; i < tail.flips && bytes.length; i += 1) {
      const at = r.int(bytes.length);
      bytes[at] ^= 1 << r.int(8);
      // Half of the flips in a header keep a valid checksum, so the mutation reaches deeper.
      const block = at - (at % 512);
      if (r.next() < 0.5 && bytes.length >= block + 512) checksum(bytes.subarray(block, block + 512));
    }
  }
  return { bytes, applied };
}

// ---------------------------------------------------------------- one input

/**
 * Runs the parser on `bytes` with the §5.5 property checks. Returns the
 * outcome ('ok' or an error code) and the handed-over entries.
 */
export async function check(bytes, { chunkSize = 1 + (bytes.length % 997), abortAt = null } = {}) {
  const entries = [];
  const open = new Set();
  const controller = new AbortController();
  let fed = 0;
  async function* source() {
    for await (const piece of chunks(bytes, chunkSize)) {
      fed += piece.length;
      if (abortAt !== null && fed >= abortAt) controller.abort();
      yield piece;
    }
  }
  const handler = {
    onGlobal() {},
    trackDuplicate: () => false,
    onEntry(h) {
      const usable = canonicalPath(h.path, DEFAULT_TAR_LIMITS.maxPathBytes);
      if (!('path' in usable) || usable.path !== h.path) throw new Error(`property: an unusable path was handed over: ${JSON.stringify(h.path)}`);
      const entry = { path: h.path, kind: h.kind, size: h.kind === 'file' ? h.size : 0 };
      entries.push(entry);
      if (h.kind !== 'file') return { write: () => { throw new Error('property: a sink for a non-file'); }, end() {}, abort() {} };
      const hash = createHash('sha256');
      let n = 0;
      const sink = {
        write(b) {
          if (controller.signal.aborted && abortAt !== null) throw new Error('property: write after the abort');
          n += b.byteLength;
          if (n > h.size) throw new Error('property: more bytes than the header size');
          hash.update(b);
        },
        end() {
          if (n !== h.size) throw new Error('property: end() before exactly size bytes');
          entry.sha256 = hash.digest('hex');
          open.delete(sink);
        },
        abort() {
          open.delete(sink);
        },
      };
      open.add(sink);
      return sink;
    },
  };
  const started = performance.now();
  let outcome;
  try {
    await parseTar(source(), handler, { ...DEFAULT_TAR_LIMITS, maxEntries: 10_000, maxPaxBytes: 64 * 1024 }, controller.signal);
    outcome = 'ok';
  } catch (error) {
    if (error?.name !== 'RepositoryFailure' || !OUTCOMES.has(error.code)) throw new Error(`property: an undocumented outcome: ${error?.name} ${error?.code} ${error?.message}`);
    outcome = error.code;
  }
  const ms = performance.now() - started;
  if (ms > 2000 + bytes.length / 1000) throw new Error(`property: ${ms} ms for ${bytes.length} bytes`);
  if (open.size) throw new Error('property: a sink stayed open after the parse');
  if (abortAt !== null && controller.signal.aborted && outcome === 'ok') throw new Error('property: completed after an abort');
  return { outcome, entries, ms };
}

// ---------------------------------------------------------------- oracle

const ORACLE = `
import sys, tarfile, hashlib, json, io
out = []
for name in sys.argv[1:]:
    try:
        es = []
        with tarfile.open(name, 'r:') as t:
            for m in t:
                kind = 'file' if m.isreg() else 'dir' if m.isdir() else 'symlink' if m.issym() else 'hardlink' if m.islnk() else 'other'
                e = {'path': m.name.rstrip('/'), 'raw': m.name, 'paxPath': m.pax_headers.get('path'), 'kind': kind, 'size': m.size if m.isreg() else 0}
                if m.isreg(): e['sha256'] = hashlib.sha256(t.extractfile(m).read()).hexdigest()
                es.append(e)
        out.append({'ok': True, 'entries': es})
    except Exception as ex:
        out.append({'ok': False, 'error': type(ex).__name__})
print(json.dumps(out))
`;

export function oracleAvailable() {
  try {
    execFileSync('python3', ['-I', '-c', 'import tarfile'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Python tarfile's view of several archives (one process). */
export function oracle(inputs) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-acq-oracle-'));
  try {
    const files = inputs.map((bytes, i) => {
      const f = path.join(dir, `${i}.tar`);
      writeFileSync(f, bytes);
      return f;
    });
    return JSON.parse(execFileSync('python3', ['-I', '-c', ORACLE, ...files], { maxBuffer: 1 << 28 }).toString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * True when one entry carries both a GNU long name (L) and a pax header (x),
 * in either order: the documented precedence difference (the pax path and
 * size win here; Python lets L win and may then mis-frame).
 */
export function hasLongNameAndPax(bytes) {
  let pending = new Set();
  for (let at = 0; at + 512 <= bytes.length; ) {
    const h = bytes.subarray(at, at + 512);
    if (h.every((b) => b === 0)) return false;
    const type = String.fromCharCode(h[156]);
    const sizeText = h.subarray(124, 136).toString('latin1').replace(/[\0 ]+$/, '');
    const size = /^[0-7]+$/.test(sizeText) ? Number.parseInt(sizeText, 8) : 0;
    if (type === 'L' || type === 'x') pending.add(type);
    else if (type !== 'g' && type !== 'K') {
      if (pending.has('L') && pending.has('x')) return true;
      pending = new Set();
    }
    at += 512 + size + ((512 - (size % 512)) % 512);
  }
  return false;
}

const key = (e) => JSON.stringify([e.path, e.kind, e.size, e.sha256 ?? null]);

/**
 * Compares our accepted entries with the oracle's. Python lists entries we
 * skip on purpose (unusable names) — those are intended strictness and are
 * removed before the comparison.
 */
export function compare(ours, theirs) {
  const usable = theirs.filter((e) => {
    const raw = e.paxPath ?? e.raw;
    const c = canonicalPath(raw, DEFAULT_TAR_LIMITS.maxPathBytes);
    // Intended strictness (documented): unusable names (incl. names that are not UTF-8, which Python
    // decodes with lone surrogates), and a non-directory whose name ends with '/', are skipped by us.
    // Directories are compared out (documented): the acquisition never uses archive directories (types come
    // from the Git listing), and Python is inconsistent about a NUL-typeflag entry named with a trailing '/'
    // (a directory on one code path, a slash-named regular file on another).
    return e.kind !== 'dir' && 'path' in c && c.path === e.path && !/[\ud800-\udfff]/.test(raw) && !raw.endsWith('/');
  });
  const a = ours.filter((e) => e.kind !== 'dir').map(key);
  const b = usable.map(key);
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

// ---------------------------------------------------------------- campaign

/** Input `i` of the campaign `seed` (deterministic: a failure can be replayed). */
export function inputFor(seed, i) {
  const r = prng(seed * 1_000_003 + i);
  const items = model(r);
  const { bytes, applied } = r.next() < 0.1 ? { bytes: Buffer.concat([...serialize(items), end()]), applied: [] } : mutate(r, items);
  const abortAt = r.next() < 0.1 && bytes.length > 1 ? 1 + r.int(bytes.length) : null;
  return { bytes, applied, abortAt };
}

/**
 * Runs `iterations` inputs from `seed`. Returns statistics; throws on the
 * first property violation (with the seed and the input in base64).
 */
export async function fuzz({ seed = 1, iterations = 2000, useOracle = oracleAvailable(), deadline = Infinity } = {}) {
  const stats = { inputs: 0, outcomes: {}, cancelled: 0, oracle: { compared: 0, equal: 0, documented: 0, ourStricter: 0, oracleStricter: 0, differences: [] }, maxMs: 0 };
  const batch = [];
  const flush = () => {
    if (!useOracle || batch.length === 0) return;
    const views = oracle(batch.map((b) => b.bytes));
    views.forEach((view, i) => {
      const ours = batch[i];
      if (ours.outcome !== 'ok') {
        if (view.ok) stats.oracle.ourStricter += 1;
        return;
      }
      if (!view.ok) {
        if (hasLongNameAndPax(ours.bytes)) {
          stats.oracle.documented += 1;
          return;
        }
        stats.oracle.oracleStricter += 1;
        stats.oracle.differences.push({ kind: 'we accept, oracle refuses', seed: ours.seed, i: ours.i, input: ours.bytes.toString('base64') });
        return;
      }
      stats.oracle.compared += 1;
      if (compare(ours.entries, view.entries)) stats.oracle.equal += 1;
      // Documented difference: a pax path and a GNU long name on one entry — the pax path wins here, the L name in Python.
      else if (hasLongNameAndPax(ours.bytes)) stats.oracle.documented += 1;
      else stats.oracle.differences.push({ kind: 'both accept, lists differ', seed: ours.seed, i: ours.i, applied: ours.applied, input: ours.bytes.toString('base64'), ours: ours.entries.map(key), theirs: view.entries.map(key) });
    });
    batch.length = 0;
  };
  for (let i = 0; i < iterations && Date.now() < deadline; i += 1) {
    const { bytes, applied, abortAt } = inputFor(seed, i);
    let result;
    try {
      result = await check(bytes, { abortAt });
    } catch (error) {
      error.message = `${error.message}\n  seed=${seed} i=${i} mutations=${applied.join(',')} input(base64)=${bytes.toString('base64')}`;
      throw error;
    }
    stats.inputs += 1;
    stats.outcomes[result.outcome] = (stats.outcomes[result.outcome] ?? 0) + 1;
    stats.maxMs = Math.max(stats.maxMs, result.ms);
    if (abortAt !== null) stats.cancelled += 1;
    else batch.push({ ...result, bytes, applied, seed, i });
    if (batch.length >= 200) flush();
  }
  flush();
  return stats;
}
