// Builds indexed files part by part for the hostile-input tests: each part can be replaced, and sizes and CRCs
// are recomputed unless a test overrides them, so a test reaches the one rule it breaks.
import {
  crc32,
  encodeBlockEntry,
  encodeHeader,
  encodeLeafEntry,
  encodePage,
  encodeRecord,
  gzipMember,
  keyWidth,
} from '@foliwake/indexed-file';

export const enc = new TextEncoder();

/** A range source over bytes: exactly the bytes asked for, or fewer at the end. */
export function bytesSource(bytes) {
  return { size: bytes.length, read: async (offset, length) => bytes.subarray(offset, offset + length) };
}

export const STRING_META = {
  format: 'fwix/2',
  key: [{ name: 'id', type: 'string' }],
  payload: 'row-json/1',
  columns: [{ name: 'id', type: 'string' }],
  tag: 'test/1',
  writer: 'fwix-writer/1',
};

export function row(id) {
  return { key: enc.encode(id), payload: enc.encode(JSON.stringify({ id })) };
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** The raw (inflated) bytes of a block of records. */
export function rawBlock(records, width = 0) {
  return concat(records.map((r) => encodeRecord(r, width)));
}

/**
 * Parts of a one-level file: `blocks` is a list of record lists. Options replace a part: `metaBytes`, `rawRoot`,
 * `root` (a member), `blockMembers`, `entries` (index entries), `header` (fields to override after computing).
 */
export function oneLevel(meta, blocks, options = {}) {
  const width = keyWidth(meta.key);
  const metaBytes = options.metaBytes ?? enc.encode(canonical(meta));
  const members = options.blockMembers ?? blocks.map((records) => gzipMember(rawBlock(records, width)));
  const entries = options.entries ?? blocks.map((records, i) => ({ key: records[0].key, size: members[i].length }));
  const rawRoot = options.rawRoot ?? encodePage(entries.map((e) => encodeBlockEntry(e, width)));
  const root = options.root ?? gzipMember(rawRoot);
  const data = concat(members);
  const recordCount = blocks.reduce((n, b) => n + b.length, 0);
  const longestKey = Math.max(0, ...blocks.flat().map((r) => r.key.length));
  return assemble({
    fields: {
      keyWidth: width,
      levels: 1,
      blockSize: 4096,
      metaBytes: metaBytes.length,
      rootBytes: root.length,
      leafBytes: 0,
      dataBytes: data.length,
      recordCount,
      blockCount: members.length,
      leafCount: 0,
      longestKey,
    },
    metaBytes,
    parts: [root, data],
    header: options.header,
  });
}

/**
 * Parts of a two-level file: `leaves` is a list of leaves, each a list of blocks (record lists). Options replace a
 * part: `leafPage(i, entries)`, `leafMember(i, member)`, `rootEntry(i, entry)`, `header`.
 */
export function twoLevels(meta, leaves, options = {}) {
  const width = keyWidth(meta.key);
  const metaBytes = enc.encode(canonical(meta));
  const leafMembers = [];
  const rootEntries = [];
  const dataParts = [];
  leaves.forEach((blocks, i) => {
    const members = blocks.map((records) => gzipMember(rawBlock(records, width)));
    const entries = blocks.map((records, j) => ({ key: records[0].key, size: members[j].length }));
    const page = options.leafPage?.(i, entries) ?? encodePage(entries.map((e) => encodeBlockEntry(e, width)));
    const member = options.leafMember?.(i, gzipMember(page)) ?? gzipMember(page);
    leafMembers.push(member);
    const bytes = members.reduce((n, m) => n + m.length, 0);
    rootEntries.push(
      options.rootEntry?.(i, { key: blocks[0][0].key, size: member.length, blocks: blocks.length, bytes }) ?? {
        key: blocks[0][0].key,
        size: member.length,
        blocks: blocks.length,
        bytes,
      },
    );
    dataParts.push(...members);
  });
  const root = gzipMember(encodePage(rootEntries.map((e) => encodeLeafEntry(e, width))));
  const leafBytes = concat(leafMembers);
  const data = concat(dataParts);
  const all = leaves.flat(2);
  return assemble({
    fields: {
      keyWidth: width,
      levels: 2,
      blockSize: 4096,
      metaBytes: metaBytes.length,
      rootBytes: root.length,
      leafBytes: leafBytes.length,
      dataBytes: data.length,
      recordCount: all.length,
      blockCount: dataParts.length,
      leafCount: leafMembers.length,
      longestKey: Math.max(...all.map((r) => r.key.length)),
    },
    metaBytes,
    parts: [root, leafBytes, data],
    header: options.header,
  });
}

function assemble({ fields, metaBytes, parts, header }) {
  const body = concat(parts);
  const computed = { ...fields, fileSize: 96 + metaBytes.length + body.length, metaCrc: crc32(metaBytes) };
  return concat([encodeHeader({ ...computed, ...header }), metaBytes, body]);
}

/** Canonical JSON of plain test values (keys sorted, no white space). */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Sets the header CRC again after a test changed header bytes. */
export function fixHeaderCrc(bytes) {
  const crc = crc32(bytes, 0, 92);
  new DataView(bytes.buffer, bytes.byteOffset).setUint32(92, crc, true);
  return bytes;
}
