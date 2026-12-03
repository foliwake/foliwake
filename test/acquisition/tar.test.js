// Archive parser and strict gunzip (GA-6; tar parser evaluation §5.6–§5.9):
// formats, pax/GNU specifics, damaged archives, bounds, cancellation,
// linear buffering, and a `git archive` corpus checked against
// `git ls-tree` and the Python tarfile oracle (test-only subprocesses).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, symlink as fsSymlink, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import zlib from 'node:zlib';

import { parseTar, DEFAULT_TAR_LIMITS } from '../../dist/sources/acquisition/tar.js';
import { gunzipStrict } from '../../dist/sources/acquisition/inflate.js';
import { removeDir, run, tempDir } from './helpers.js';
import { chunks, dir, end, extended, file, gzip, header, longName, pad, pax, paxData, symlink } from './tarbuild.js';

const dirs = [];
after(() => Promise.all(dirs.map(removeDir)));
const LIMITS = { ...DEFAULT_TAR_LIMITS };

/** Parses `tar` (bytes or async source); records every handed-over entry and checks the sink contract. */
async function collect(source, { limits = LIMITS, signal, track = () => true, sinks = true } = {}) {
  const entries = [];
  const skipped = [];
  const globals = [];
  const events = [];
  const handler = {
    onGlobal: (g) => globals.push(g),
    trackDuplicate: track,
    onSkipped: (why) => skipped.push(why),
    onEntry: (h) => {
      const entry = { path: h.path, kind: h.kind, size: h.size, linkname: h.linkname, mode: h.mode };
      entries.push(entry);
      if (!sinks) return null;
      const hash = createHash('sha256');
      let n = 0;
      const sink = {
        write: (b) => {
          assert.ok(h.kind === 'file', 'only regular files get a sink');
          n += b.byteLength;
          assert.ok(n <= h.size, 'a sink never receives more than its size');
          hash.update(b);
          events.push(['write', h.path]);
        },
        end: () => {
          assert.equal(n, h.size, 'end() only after exactly size bytes');
          entry.sha256 = hash.digest('hex');
          events.push(['end', h.path]);
        },
        abort: () => events.push(['abort', h.path]),
      };
      return sink;
    },
  };
  const src = Buffer.isBuffer(source) ? chunks(source, 512 * 7 + 3) : source;
  const result = await parseTar(src, handler, limits, signal);
  return { ...result, entries, skippedReasons: skipped, globals, events };
}

const refused = (code = 'SOURCE_INVALID_OUTPUT', pattern = /./) => (e) => e.code === code && pattern.test(e.message) && e.name === 'RepositoryFailure';
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

test('ustar + pax global comment + files, dirs, links: entries in order, bytes intact', async () => {
  const tar = Buffer.concat([pax({ comment: 'a'.repeat(40) }, true), dir('top/'), file('top/a.md', 'hello'), symlink('top/link', 'a.md'), header({ name: 'top/hard', type: '1', linkname: 'top/a.md' }), file('top/empty', ''), end()]);
  const r = await collect(tar);
  assert.deepEqual(r.globals, [{ comment: 'a'.repeat(40) }]);
  assert.deepEqual(r.entries.map((e) => [e.path, e.kind, e.size, e.linkname]), [['top', 'dir', 0, null], ['top/a.md', 'file', 5, null], ['top/link', 'symlink', 0, 'a.md'], ['top/hard', 'hardlink', 0, 'top/a.md'], ['top/empty', 'file', 0, null]]);
  assert.equal(r.entries[1].sha256, sha256('hello'));
  assert.equal(r.entries[4].sha256, sha256(''));
});

test('pax and GNU specifics: path/size/linkpath overrides, unknown keys ignored, L/K long names, L+x (pax wins), base-256 size, ustar prefix', async () => {
  const long = `top/${'x'.repeat(300)}.md`;
  const base256 = Buffer.alloc(12);
  base256[0] = 0x80;
  base256.writeUInt32BE(3, 8);
  const tar = Buffer.concat([
    pax({ path: 'top/from-pax.md', 'SCHILY.xattr.user.x': 'y', mtime: '1.5' }),
    file('top/ignored-name.md', 'abc'),
    pax({ size: '4' }),
    header({ name: 'top/size.md', size: 999 }),
    Buffer.from('wxyz'),
    pad(4),
    pax({ linkpath: 'target-from-pax' }),
    symlink('top/l', 'short'),
    longName(long),
    file('ignored', 'L'),
    extended('K', Buffer.from('long-link-target\0'), '././@LongLink'),
    symlink('top/k', 'x'),
    longName('top/from-L.md'),
    pax({ path: 'top/pax-wins.md' }),
    file('ignored2', 'P'),
    header({ name: 'top/b256', rawSize: base256 }),
    Buffer.from('abc'),
    pad(3),
    file('name.md', 'p', { prefix: 'top/prefixed' }),
    end(),
  ]);
  const r = await collect(tar);
  assert.deepEqual(
    r.entries.map((e) => [e.path, e.size, e.linkname]),
    [['top/from-pax.md', 3, null], ['top/size.md', 4, null], ['top/l', 0, 'target-from-pax'], [long, 1, null], ['top/k', 0, 'long-link-target'], ['top/pax-wins.md', 1, null], ['top/b256', 3, null], ['top/prefixed/name.md', 1, null]],
  );
});

test('refused formats and records: v7, sparse (S and GNU.sparse.*), duplicate pax keys, global path/size, two x, two g, x without entry', async () => {
  const cases = [
    [Buffer.concat([header({ name: 'a', magic: '\0\0\0\0\0\0\0\0' }), end()]), /v7/],
    [Buffer.concat([header({ name: 'a', type: 'S' }), end()]), /sparse/],
    [Buffer.concat([pax({ 'GNU.sparse.size': '10' }), file('a', 'x'), end()]), /sparse/],
    [Buffer.concat([extended('x', Buffer.concat([paxData({ path: 'a' }), paxData({ path: 'b' })])), file('c', 'x'), end()]), /duplicate key/],
    [Buffer.concat([pax({ path: 'p' }, true), file('a', 'x'), end()]), /global header with "path"/],
    [Buffer.concat([pax({ size: '1' }, true), file('a', 'x'), end()]), /global header with "size"/],
    [Buffer.concat([pax({ path: 'a' }), pax({ path: 'b' }), file('c', 'x'), end()]), /two pax headers/],
    [Buffer.concat([pax({ comment: 'a' }, true), pax({ comment: 'b' }, true), end()]), /more than one pax global/],
    [Buffer.concat([pax({ path: 'a' }), end()]), /extended header without an entry/],
    [Buffer.concat([longName('a'), longName('b'), file('c', 'x'), end()]), /two GNU long names/],
    [Buffer.concat([extended('x', Buffer.from('4 a=\n')), file('c', 'x'), end()]), /pax/],
    [Buffer.concat([extended('x', Buffer.from('11 noequal\n')), file('c', 'x'), end()]), /without a key/],
    [Buffer.concat([extended('x', Buffer.from('99 path=x\n')), file('c', 'x'), end()]), /overruns/],
    [Buffer.concat([extended('x', Buffer.from('0x1 path=x\n')), file('c', 'x'), end()]), /record length/],
    [Buffer.concat([extended('x', Buffer.concat([Buffer.from('11 path='), Buffer.from([0xff, 0xfe]), Buffer.from('\n')])), file('c', 'x'), end()]), /UTF-8/],
    [Buffer.concat([pax({ size: '12abc' }), file('c', 'x'), end()]), /pax size/],
  ];
  for (const [tar, pattern] of cases) await assert.rejects(collect(tar), refused('SOURCE_INVALID_OUTPUT', pattern), String(pattern));
});

test('damaged framing: checksum, truncation at every block, missing end marker, single end block, non-zero data after the end, trailing bytes cap', async () => {
  await assert.rejects(collect(Buffer.concat([header({ name: 'a', size: 0, badChecksum: true }), end()])), refused('SOURCE_INVALID_OUTPUT', /checksum/));
  const good = Buffer.concat([file('a', 'x'.repeat(700)), file('b', 'y'), end()]);
  for (let cut = 512; cut < good.length; cut += 512) await assert.rejects(collect(good.subarray(0, cut)), refused(), `cut at ${cut}`);
  await assert.rejects(collect(good.subarray(0, good.length - 512)), refused('SOURCE_INVALID_OUTPUT', /single zero block|end-of-archive/));
  await assert.rejects(collect(Buffer.concat([file('a', 'x'), Buffer.alloc(512), file('b', 'y'), end()])), refused('SOURCE_INVALID_OUTPUT', /single zero block/));
  await assert.rejects(collect(Buffer.concat([good, Buffer.from('garbage')])), refused('SOURCE_INVALID_OUTPUT', /non-zero data/));
  await assert.rejects(collect(Buffer.concat([good, Buffer.alloc(4096)]), { limits: { ...LIMITS, maxTrailingBytes: 1024 } }), refused('SOURCE_INVALID_OUTPUT', /more data after/));
  assert.equal((await collect(Buffer.concat([good, Buffer.alloc(8192)]))).entries.length, 2, 'git archive pads with zeros: accepted within the cap');
});

test('a failure inside an entry aborts its sink (never end); no write after the failure', async () => {
  const tar = Buffer.concat([file('a', 'x'.repeat(2000)), end()]);
  const r = { events: [] };
  await assert.rejects(
    parseTar(chunks(tar.subarray(0, 1200), 100), {
      onGlobal() {},
      onEntry: () => ({ write: () => r.events.push('write'), end: () => r.events.push('end'), abort: () => r.events.push('abort') }),
    }),
    refused('SOURCE_INVALID_OUTPUT', /truncated/),
  );
  assert.equal(r.events.at(-1), 'abort');
  assert.ok(!r.events.includes('end'));
});

test('unusable names are skipped and counted, never handed over; duplicates refuse only where tracked', async () => {
  const tar = Buffer.concat([file('../escape', 'x'), file('/abs', 'x'), file('a\\b', 'x'), file('ctl\u0001', 'x'), file('a/./b', 'x'), header({ name: '', rawName: Buffer.from([0x66, 0xff, 0x6f]), size: 0 }), file('ok.md', 'x'), file('dirlike/', 'x'), end()]);
  const r = await collect(tar);
  assert.deepEqual(r.entries.map((e) => e.path), ['ok.md']);
  assert.equal(r.skipped, 7);
  const dup = Buffer.concat([file('top/sub/a.md', '1'), file('top/sub/a.md', '2'), file('top/other/b', '1'), file('top/other/b', '2'), end()]);
  await assert.rejects(collect(dup), refused('SOURCE_INVALID_OUTPUT', /duplicate path/));
  const onlySub = await collect(Buffer.concat([file('top/other/b', '1'), file('top/other/b', '2'), end()]), { track: (p) => p.startsWith('top/sub/') });
  assert.equal(onlySub.entries.length, 2, 'duplicates outside the tracked folder are not remembered');
});

test('bounds: oversized extended headers are refused before their data; entry count; 2^53 sizes; long paths', async () => {
  // A 1 GiB pax header and GNU long name: refused from the header alone (the data is never there).
  await assert.rejects(collect(header({ name: 'x', type: 'x', size: 1024 ** 3 })), refused('SOURCE_LIMIT_EXCEEDED', /extended header/));
  await assert.rejects(collect(header({ name: 'x', type: 'L', size: 1024 ** 3 })), refused('SOURCE_LIMIT_EXCEEDED', /extended header/));
  const many = Buffer.concat([...Array.from({ length: 1001 }, (_, i) => file(`f${i}`, '')), end()]);
  await assert.rejects(collect(many, { limits: { ...LIMITS, maxEntries: 1000 } }), refused('SOURCE_LIMIT_EXCEEDED', /more than 1000 entries/));
  const huge = Buffer.alloc(12);
  huge[0] = 0x80;
  huge.writeUInt32BE(0x200000, 4); // 2^53
  await assert.rejects(collect(Buffer.concat([header({ name: 'a', rawSize: huge }), end()])), refused('SOURCE_INVALID_OUTPUT', /too large/));
  const negative = Buffer.alloc(12, 0xff);
  await assert.rejects(collect(Buffer.concat([header({ name: 'a', rawSize: negative }), end()])), refused('SOURCE_INVALID_OUTPUT', /negative/));
  await assert.rejects(collect(Buffer.concat([pax({ size: String(2 ** 53) }), file('a', ''), end()])), refused('SOURCE_INVALID_OUTPUT', /pax size/));
  const longPath = Buffer.concat([pax({ path: `top/${'p'.repeat(4093)}` }), file('x', ''), end()]);
  const r = await collect(longPath);
  assert.deepEqual([r.entries.length, r.skipped], [0, 1], 'a path over 4096 bytes is never handed over');
  // 10^5 alternating x headers without entries: refused at the second.
  await assert.rejects(collect(Buffer.concat(Array.from({ length: 1000 }, () => pax({ path: 'a' })))), refused('SOURCE_INVALID_OUTPUT', /two pax headers/));
});

test('100,000 zero-length files: linear time, bounded memory (only tracked paths are remembered)', async () => {
  const one = file('top/f', '');
  const n = 100_000;
  async function* source() {
    for (let i = 0; i < n; i += 1) yield one;
    yield end();
  }
  const before = process.memoryUsage().heapUsed;
  const started = performance.now();
  const r = await parseTar(source(), { onGlobal() {}, onEntry: () => null, trackDuplicate: () => false }, { ...LIMITS, maxEntries: 200_000 });
  const ms = performance.now() - started;
  assert.equal(r.entries, n);
  assert.ok(ms < 20_000, `took ${ms} ms`);
  assert.ok(process.memoryUsage().heapUsed - before < 64 * 1024 * 1024);
});

// 1-byte chunks: entry data (Reader.pass) and one large extended header
// (Reader.read of one block), at 32 KiB and 4x that.
const SHAPES = [
  ['file data', (bytes) => Buffer.concat([file('a', Buffer.alloc(bytes, 1)), end()]), () => 3 * 512], // header + end marker
  ['pax header', (bytes) => Buffer.concat([pax({ comment: 'x'.repeat(bytes) }), file('a', ''), end()]), (tar) => tar.length], // every byte is a header block
];
const parse1 = (tar) => parseTar(chunks(tar, 1), { onGlobal() {}, onEntry: () => ({ write() {}, end() {}, abort() {} }) });

test('1-byte chunks, deterministic cost model: at most 2 chunks queued, only header bytes copied, each once', async () => {
  for (const [what, build, copied] of SHAPES) {
    for (const bytes of [32 * 1024, 128 * 1024]) {
      const tar = build(bytes);
      const { buffering } = await parse1(tar);
      // Queueing a block's chunks before copying them made the pax case quadratic (Array#shift over n chunks).
      assert.ok(buffering.peakQueuedChunks <= 2, `${what} ${bytes}: ${buffering.peakQueuedChunks} chunks queued at once`);
      // Header blocks (with an extended header's data) are copied exactly once; entry data and its padding never.
      assert.equal(buffering.copiedBytes, copied(tar), `${what} ${bytes}: bytes copied`);
    }
  }
});

// CPU time of this process (ms) for parsing each of `tars` once. Not wall
// time: time spent descheduled on a loaded host is no cost of the parser. CPU
// time is still inflated by load (slower cores; in a VM, vCPU time stolen by
// the host is charged to the guest process), so samples are compared by their
// minimum: the least disturbed sample estimates the intrinsic cost, noise only
// ever adds.
async function cpuMs(tars) {
  const before = process.cpuUsage();
  for (const tar of tars) await parse1(tar);
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1000;
}

test('1-byte chunks are linear: 4x the input in 1-byte chunks takes well under 16x the time (a quadratic reader would)', async () => {
  for (const [what, build] of SHAPES) {
    await cpuMs([build(8 * 1024)]); // warm-up
    const small = build(32 * 1024);
    const large = build(128 * 1024);
    // One sample of the small input is four back-to-back parses, so both
    // samples last about as long when the cost is linear and are equally
    // exposed to load (a single short sample is far likelier to be undisturbed
    // than a long one, which skewed the ratio of minima under load). The bound
    // is unchanged: one large parse < 9x one small parse (linear about 4x,
    // quadratic about 16x; the queue-shift defect measured 45-80x). Order
    // alternates; sampling stops once the minima are under the bound, at the
    // latest after 12 rounds.
    const smalls = [];
    const larges = [];
    for (let round = 0; round < 12; round += 1) {
      if (round % 2 === 0) {
        smalls.push((await cpuMs([small, small, small, small])) / 4);
        larges.push(await cpuMs([large]));
      } else {
        larges.push(await cpuMs([large]));
        smalls.push((await cpuMs([small, small, small, small])) / 4);
      }
      if (round >= 2 && Math.min(...larges) < 9 * Math.min(...smalls)) break;
    }
    const ratio = Math.min(...larges) / Math.min(...smalls);
    assert.ok(ratio < 9, `${what}: CPU per 32 KiB parse ${smalls.map((v) => v.toFixed(0)).join('/')} ms, per 128 KiB parse ${larges.map((v) => v.toFixed(0)).join('/')} ms; ratio of minima ${ratio.toFixed(1)}`);
  }
});

test('cancellation at random offsets: SOURCE_CANCELLED within one chunk; the open sink is aborted; no write after the abort', async () => {
  const tar = Buffer.concat([file('a', Buffer.alloc(40_000, 1)), file('b', Buffer.alloc(40_000, 2)), end()]);
  for (let i = 0; i < 200; i += 1) {
    const at = 1 + ((i * 7919) % (tar.length - 2));
    const controller = new AbortController();
    const log = [];
    let fed = 0;
    async function* source() {
      for (let o = 0; o < tar.length; o += 1000) {
        const piece = tar.subarray(o, o + 1000);
        fed += piece.length;
        if (fed >= at && !controller.signal.aborted) controller.abort();
        yield piece;
      }
    }
    await assert.rejects(
      parseTar(source(), { onGlobal() {}, onEntry: () => ({ write: () => log.push(controller.signal.aborted ? 'late-write' : 'write'), end: () => log.push('end'), abort: () => log.push('abort') }) }, LIMITS, controller.signal),
      (e) => e.code === 'SOURCE_CANCELLED',
      `offset ${at}`,
    );
    assert.ok(!log.includes('late-write'), `no write after the abort (offset ${at})`);
    if (log.includes('write') && log.at(-1) !== 'end') assert.equal(log.at(-1), 'abort');
  }
});

// ---------------------------------------------------------------- gzip

async function inflateAll(gz, limits = { maxInflatedBytes: 1024 ** 3, maxRatio: 1000 }, signal) {
  const out = [];
  for await (const c of gunzipStrict(Readable.from(chunks(gz, 1000)), limits, signal)) out.push(c);
  return Buffer.concat(out);
}

test('gzip: one member exactly; truncation, CRC and size errors, trailing bytes and a second member are refused', async () => {
  const data = Buffer.from('hello gzip '.repeat(1000));
  const gz = zlib.gzipSync(data);
  assert.deepEqual(await inflateAll(gz), data);
  const named = zlib.gzipSync(data);
  named[3] |= 0x08; // FNAME: insert a name after the 10-byte header
  assert.deepEqual(await inflateAll(Buffer.concat([named.subarray(0, 10), Buffer.from('name.tar\0'), named.subarray(10)])), data);
  await assert.rejects(inflateAll(gz.subarray(0, gz.length - 3)), refused('SOURCE_INVALID_OUTPUT', /truncated gzip trailer/));
  await assert.rejects(inflateAll(gz.subarray(0, gz.length - 20)), refused('SOURCE_INVALID_OUTPUT'));
  const badCrc = Buffer.from(gz);
  badCrc[badCrc.length - 8] ^= 1;
  await assert.rejects(inflateAll(badCrc), refused('SOURCE_INVALID_OUTPUT', /CRC/));
  const badSize = Buffer.from(gz);
  badSize[badSize.length - 1] ^= 1;
  await assert.rejects(inflateAll(badSize), refused('SOURCE_INVALID_OUTPUT', /size mismatch/));
  await assert.rejects(inflateAll(Buffer.concat([gz, Buffer.from('x')])), refused('SOURCE_INVALID_OUTPUT', /after the gzip member/));
  await assert.rejects(inflateAll(Buffer.concat([gz, zlib.gzipSync(Buffer.from('second'))])), refused('SOURCE_INVALID_OUTPUT', /after the gzip member/));
  await assert.rejects(inflateAll(Buffer.from('not gzip at all')), refused('SOURCE_INVALID_OUTPUT', /not gzip/));
  const corrupt = Buffer.from(gz);
  corrupt[20] ^= 0xff;
  await assert.rejects(inflateAll(corrupt), refused('SOURCE_INVALID_OUTPUT'));
});

test('gzip bomb: stopped by the inflate cap and by the ratio guard after 1 MiB, with bounded memory', async () => {
  const bomb = zlib.gzipSync(Buffer.alloc(256 * 1024 * 1024), { level: 9 });
  const before = process.memoryUsage().rss;
  await assert.rejects(inflateAll(bomb, { maxInflatedBytes: 8 * 1024 * 1024, maxRatio: 1_000_000 }), refused('SOURCE_LIMIT_EXCEEDED', /inflates beyond/));
  await assert.rejects(inflateAll(bomb, { maxInflatedBytes: 1024 ** 3, maxRatio: 100 }), refused('SOURCE_LIMIT_EXCEEDED', /ratio/));
  assert.ok(process.memoryUsage().rss - before < 64 * 1024 * 1024, 'memory stays bounded');
});

test('gzip: cancellation stops the inflater and destroys the source', async () => {
  const controller = new AbortController();
  const source = Readable.from(chunks(zlib.gzipSync(Buffer.alloc(4 * 1024 * 1024, 3)), 4096));
  let n = 0;
  await assert.rejects(
    (async () => {
      for await (const c of gunzipStrict(source, { maxInflatedBytes: 1024 ** 3, maxRatio: 1e9 }, controller.signal)) {
        n += c.length;
        if (n > 100_000) controller.abort();
      }
    })(),
    (e) => e.code === 'SOURCE_CANCELLED',
  );
  assert.ok(source.destroyed);
});

// ---------------------------------------------------------------- git archive corpus + oracle

const ORACLE = `
import sys, tarfile, hashlib, json
out = []
with tarfile.open(sys.argv[1], 'r:gz') as t:
    for m in t:
        kind = 'file' if m.isreg() else 'dir' if m.isdir() else 'symlink' if m.issym() else 'hardlink' if m.islnk() else 'other'
        e = {'path': m.name.rstrip('/'), 'kind': kind, 'size': m.size if m.isreg() else 0}
        if m.isreg(): e['sha256'] = hashlib.sha256(t.extractfile(m).read()).hexdigest()
        out.append(e)
print(json.dumps(out))
`;

test('git archive corpus (long, Unicode NFC/NFD, empty, executable, symlink, gitlink, export-ignore, export-subst): equals git ls-tree and the Python tarfile oracle', async () => {
  const d = await tempDir('corpus');
  dirs.push(d);
  const repo = path.join(d, 'repo');
  await mkdir(path.join(repo, 'docs', 'deep'), { recursive: true });
  const git = (...args) => run('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'core.precomposeunicode=false', ...args], { maxBuffer: 64 * 1024 * 1024 });
  await git('init', '-q', '-b', 'main');
  const long100 = `docs/${'l'.repeat(120)}.md`;
  const long255 = `docs/deep/${'n'.repeat(250)}.md`;
  const files = {
    'docs/a.md': '# A\n',
    [long100]: 'long 100\n',
    [long255]: 'long 255\n',
    'docs/café.md': 'NFC\n',
    'docs/café-nfd.md': 'NFD\n',
    'docs/empty.md': '',
    'docs/run.sh': '#!/bin/sh\n',
    'docs/ignored.md': 'export-ignore\n',
    'docs/subst.md': 'commit $Format:%H$\n',
    '.gitattributes': 'docs/ignored.md export-ignore\ndocs/subst.md export-subst\n',
  };
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, name)), { recursive: true });
    await writeFile(path.join(repo, name), text);
  }
  await chmod(path.join(repo, 'docs/run.sh'), 0o755);
  await fsSymlink('a.md', path.join(repo, 'docs/link.md'));
  await git('add', '-A');
  await git('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},docs/submodule`);
  await git('commit', '-q', '-m', 'corpus');
  const commit = (await git('rev-parse', 'HEAD')).stdout.trim();
  const archive = path.join(d, 'a.tar.gz');
  await git('archive', '--format=tar.gz', `--prefix=top/`, '-o', archive, commit);
  const bytes = await (await import('node:fs/promises')).readFile(archive);
  const gz = { inflated: 0 };
  const r = await collect(gunzipStrict(Readable.from(chunks(bytes, 777)), { maxInflatedBytes: 1024 ** 3, maxRatio: 1000 }, undefined, gz));
  assert.deepEqual(r.globals, [{ comment: commit }]);
  // Every listed regular blob that git archives unchanged has exactly its bytes.
  const tree = (await git('ls-tree', '-r', '-z', '-l', commit)).stdout.split('\0').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    const [mode, type, oid, size] = line.slice(0, tab).split(/\s+/);
    return { path: line.slice(tab + 1), mode, type, oid, size };
  });
  const byPath = new Map(r.entries.map((e) => [e.path, e]));
  for (const t of tree) {
    const got = byPath.get(`top/${t.path}`);
    if (t.path === 'docs/ignored.md') assert.equal(got, undefined, 'export-ignore: absent from the archive');
    else if (t.type === 'commit') assert.equal(got?.kind, 'dir', 'a gitlink is an empty directory in the archive (never evidence: the tree is the source of truth)');
    else if (t.mode === '120000') assert.deepEqual([got.kind, got.linkname], ['symlink', 'a.md']);
    else if (t.path === 'docs/subst.md') assert.notEqual(got.sha256, sha256(files['docs/subst.md']), 'export-subst changed the bytes (tree verification repairs it)');
    else {
      const blob = (await run('git', ['-C', repo, 'cat-file', 'blob', t.oid], { encoding: 'buffer', maxBuffer: 1 << 26 })).stdout;
      assert.equal(got.sha256, sha256(blob), t.path);
      assert.equal(got.size, Number(t.size));
    }
  }
  // Differential: the Python tarfile oracle sees the same entries.
  const oracle = JSON.parse((await run('python3', ['-I', '-c', ORACLE, archive], { maxBuffer: 1 << 26 })).stdout);
  assert.deepEqual(
    oracle.map((e) => [e.path.normalize('NFC') === e.path ? e.path : e.path, e.kind, e.size, e.sha256 ?? null]),
    r.entries.map((e) => [e.path, e.kind, e.kind === 'file' ? e.size : 0, e.sha256 ?? null]),
  );
});

test('a refused archive closes its source (the socket and the inflater are released)', async () => {
  let closed = false;
  async function* source() {
    try {
      yield Buffer.concat([header({ name: 'a', size: 0, badChecksum: true })]);
      yield Buffer.alloc(512);
    } finally {
      closed = true;
    }
  }
  await assert.rejects(parseTar(source(), { onGlobal() {}, onEntry: () => null }), (e) => e.code === 'SOURCE_INVALID_OUTPUT');
  assert.equal(closed, true);
});
