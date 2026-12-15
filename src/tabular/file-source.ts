// A range source over a local file: exactly the bytes asked for, read with positioned reads.
import { open } from 'node:fs/promises';

import type { RangeSource } from '@foliwake/indexed-file';

export async function fileRangeSource(file: string): Promise<{ source: RangeSource; close: () => Promise<void> }> {
  const handle = await open(file, 'r');
  let size: number;
  try {
    size = (await handle.stat()).size;
  } catch (error) {
    await handle.close();
    throw error;
  }
  const source: RangeSource = {
    size,
    read: async (offset, length) => {
      const buffer = new Uint8Array(length);
      let done = 0;
      while (done < length) {
        const { bytesRead } = await handle.read(buffer, done, length - done, offset + done);
        if (bytesRead === 0) break;
        done += bytesRead;
      }
      return buffer.subarray(0, done);
    },
  };
  return { source, close: () => handle.close() };
}
