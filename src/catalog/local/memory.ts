// The last answers of a server about the items a working folder names, for work without it: `<user cache
// folder>/bindings/<server origin>/<site>.json`. A cache: a file that cannot be read or written costs nothing else.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { userCacheDir } from '../../files/local/cache-dir.js';
import { withTemporary } from '../../files/local/folder.js';
import type { LocalAsset } from './server.js';

const SCHEMA = 'asset-answers/1';

export interface Remembered {
  /** When the server said it (ISO 8601). */
  at: string;
  item: LocalAsset;
}

export type Memory = Map<string, Remembered>;

const fileOf = ({ origin, site }: { origin: string; site: string }): string =>
  path.join(userCacheDir(), 'bindings', encodeURIComponent(origin), `${encodeURIComponent(site)}.json`);

export async function recall(place: { origin: string; site: string }): Promise<Memory> {
  try {
    const record = JSON.parse(await readFile(fileOf(place), 'utf8')) as { schema?: string; names?: object };
    return new Map(record.schema === SCHEMA ? Object.entries(record.names ?? {}) : []);
  } catch {
    return new Map();
  }
}

/** Adds answers to what is remembered; the names of other folders of the site stay. */
export async function remember(place: { origin: string; site: string }, answers: Memory): Promise<void> {
  if (answers.size === 0) return;
  const names = Object.fromEntries([...(await recall(place)), ...answers]);
  const file = fileOf(place);
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await withTemporary(file, async (temporary) => {
      await writeFile(temporary, JSON.stringify({ schema: SCHEMA, names }), { mode: 0o600 });
      await rename(temporary, file);
    });
  } catch {
    // The next work without the server has no answer: said there.
  }
}
