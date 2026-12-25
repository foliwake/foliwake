// The last answers of a server about the items a working folder names, for work without it: `<user cache
// folder>/bindings/<server origin>/<site>.json`. A "no" of the server is remembered as well as a "yes": an unknown name
// is taken out, and a refusal of the site forgets everything of it. A file that cannot be read holds nothing.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { userCacheDir } from '../../files/local/cache-dir.js';
import { withTemporary } from '../../files/local/folder.js';
import type { LocalAsset, MemoryPlace, NamesAnswer } from './server.js';

const SCHEMA = 'asset-answers/1';

export interface Remembered {
  /** When the server said it (ISO 8601). */
  at: string;
  item: LocalAsset;
  /** The site's limit of an image then. */
  maxBytes: number;
}

export type Memory = Map<string, Remembered>;

const fileOf = ({ origin, site }: MemoryPlace): string =>
  path.join(userCacheDir(), 'bindings', encodeURIComponent(origin), `${encodeURIComponent(site)}.json`);

/** `memory` after an answer: known names as they are now, unknown ones gone. */
export function learned(memory: Memory, { names, maxBytes }: NamesAnswer, at: string): Memory {
  const now = new Map(memory);
  for (const { name, item } of names) {
    if (item === null) now.delete(name);
    else now.set(name, { at, item, maxBytes });
  }
  return now;
}

export async function recall(place: MemoryPlace): Promise<Memory> {
  try {
    const record = JSON.parse(await readFile(fileOf(place), 'utf8')) as { schema?: string; names?: object };
    return new Map(record.schema === SCHEMA ? Object.entries(record.names ?? {}) : []);
  } catch {
    return new Map();
  }
}

async function write(place: MemoryPlace, memory: Memory): Promise<void> {
  const file = fileOf(place);
  await mkdir(path.dirname(file), { recursive: true });
  await withTemporary(file, async (temporary) => {
    const record = { schema: SCHEMA, names: Object.fromEntries(memory) };
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
    await rename(temporary, file);
  });
}

/** Everything remembered of a site, forgotten: the server refused it, or nobody is signed in any more. */
export async function forgetSite(place: MemoryPlace): Promise<void> {
  await rm(fileOf(place), { force: true });
}

/** Keeps an answer; the names of other folders of the site stay. What cannot be kept is forgotten, never left old. */
export async function remember(place: MemoryPlace, answer: NamesAnswer, at: string): Promise<void> {
  try {
    await write(place, learned(await recall(place), answer, at));
  } catch {
    await forgetSite(place).catch(() => undefined);
  }
}
