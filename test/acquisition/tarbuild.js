// Minimal tar writer for adversarial fixtures and the structured fuzzer
// (tests only; ported from the spike's tarbuild.ts).
import zlib from 'node:zlib';

/** One 512-byte header. `rawSize`: 12 raw bytes for the size field (base-256, garbage). */
export function header(h) {
  const b = Buffer.alloc(512);
  (h.rawName ?? Buffer.from(h.name ?? '')).copy(b, 0, 0, 100);
  b.write(`${(h.mode ?? 0o644).toString(8).padStart(7, '0')}\0`, 100, 'latin1');
  b.write('0000000\0', 108, 'latin1');
  b.write('0000000\0', 116, 'latin1');
  if (h.rawSize) h.rawSize.copy(b, 124, 0, 12);
  else b.write(`${(h.size ?? 0).toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  b.write('00000000000\0', 136, 'latin1');
  b.write(h.type ?? '0', 156, 'latin1');
  if (h.linkname) Buffer.from(h.linkname).copy(b, 157, 0, 100);
  if (h.magic !== undefined) b.write(h.magic, 257, 'latin1');
  else if (h.gnu) b.write('ustar  \0', 257, 'latin1');
  else b.write('ustar\u000000', 257, 'latin1');
  if (h.prefix) Buffer.from(h.prefix).copy(b, 345, 0, 155);
  return checksum(b, h.badChecksum);
}

export function checksum(b, bad = false) {
  b.fill(0x20, 148, 156);
  let sum = 0;
  for (const x of b) sum += x;
  if (bad) sum += 1;
  b.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return b;
}

export const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);

export function paxRecord(key, value) {
  const body = Buffer.concat([Buffer.from(` ${key}=`), Buffer.isBuffer(value) ? value : Buffer.from(String(value)), Buffer.from('\n')]);
  let len = body.length + 1;
  while (String(len).length + body.length !== len) len = String(len).length + body.length;
  return Buffer.concat([Buffer.from(String(len)), body]);
}

export function paxData(records) {
  return Buffer.concat(Object.entries(records).map(([k, v]) => paxRecord(k, v)));
}

export function extended(type, data, name = type === 'g' ? 'pax_global_header' : '././@PaxHeader') {
  return Buffer.concat([header({ name, size: data.length, type }), data, pad(data.length)]);
}

export const pax = (records, global = false) => extended(global ? 'g' : 'x', paxData(records));
export const longName = (name) => extended('L', Buffer.concat([Buffer.from(name), Buffer.alloc(1)]), '././@LongLink');

export function file(name, data, extra = {}) {
  const d = Buffer.from(data);
  return Buffer.concat([header({ name, size: d.length, ...extra }), d, pad(d.length)]);
}

export const dir = (name) => header({ name: name.endsWith('/') ? name : `${name}/`, type: '5', mode: 0o755 });
export const symlink = (name, target) => header({ name, type: '2', linkname: target, mode: 0o777 });
export const end = () => Buffer.alloc(1024);

export const gzip = (tar) => zlib.gzipSync(tar);

/** Async source of `bytes` in chunks of `size`. */
export async function* chunks(bytes, size = 65536) {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

/** Seeded PRNG (mulberry32). */
export function prng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)] };
}
