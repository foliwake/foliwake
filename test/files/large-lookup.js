// Lookups in an indexed file on disk and through an origin, for the tests of large files: the record of the last block,
// read from the origin by byte ranges and compared with the file itself.
import assert from 'node:assert/strict';
import { open } from 'node:fs/promises';
import http from 'node:http';

import { openIndexedFile } from '@foliwake/indexed-file';

// One ranged GET on a connection of its own: between two lookups of a long test a kept one may be closed.
function getRange(url, range) {
  const headers = { range, 'accept-encoding': 'identity' };
  return new Promise((resolve, reject) => {
    const asking = http.get(url, { agent: false, headers }, async (answer) => {
      const { statusCode: status } = answer;
      const chunks = await answer.toArray().catch(reject);
      if (chunks) resolve({ status, contentRange: answer.headers['content-range'], bytes: Buffer.concat(chunks) });
    });
    asking.on('error', reject);
  });
}

/** A range source over an origin's address; every answer must be exactly the range asked for. */
export function originSource(url, size) {
  const seen = { requests: 0, bytes: 0 };
  async function read(offset, length) {
    const last = offset + length - 1;
    const { status, contentRange, bytes } = await getRange(url, `bytes=${offset}-${last}`);
    assert.deepEqual([status, contentRange], [206, `bytes ${offset}-${last}/${size}`]);
    seen.requests += 1;
    seen.bytes += bytes.length;
    return new Uint8Array(bytes);
  }
  return { size, read, seen };
}

// The first key of the file's last block, from its index.
async function lastBlockKey(file) {
  const { header, blocks, leaves } = file.opened;
  if (header.levels === 1) return blocks.at(-1).entry.key;
  return (await file.leaf(leaves.length - 1)).keys.at(-1);
}

/** A record of the last block of the file on disk: what a lookup through an origin must find. */
export async function lastRecordOf(path, size) {
  const handle = await open(path, 'r');
  try {
    const read = async (offset, length) => {
      const bytes = new Uint8Array(length);
      await handle.read(bytes, 0, length, offset);
      return bytes;
    };
    const file = await openIndexedFile({ size, read });
    return await file.get(await lastBlockKey(file));
  } finally {
    await handle.close();
  }
}

/** Looks `expected` up through the origin; what the lookup read. */
export async function lookedUp(url, size, expected) {
  const source = originSource(url, size);
  const found = await (await openIndexedFile(source)).get(expected.key);
  assert.deepEqual(found, expected);
  return source.seen;
}
