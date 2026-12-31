// `<data>/.server-start.json`: which engine, in which image, last started a server on this data folder, and when. A backup reads it: a
// start during the backup means that the image may have been switched meanwhile (src/server/backup/).
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { engineIdentity } from '../../shared/engine-identity.js';
import type { EngineRecord } from '../backup/manifest.js';
import { publishFile } from '../../shared/publish-file.js';

const START_FILE = '.server-start.json';

export interface ServerStartRecord {
  /** A record that an older engine wrote has neither the commit nor the position. */
  engine: EngineRecord;
  startedAt: string;
  /** The image as the instance's settings named it (FOLIWAKE_IMAGE); null outside `foliwake docker`. */
  image: string | null;
}

/** Called under the start lock of the folder (first-start.ts). */
export function recordServerStart(dataDir: string, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env): void {
  const image = env.FOLIWAKE_IMAGE || null;
  const record: ServerStartRecord = { engine: engineIdentity(), startedAt: now.toISOString(), image };
  publishFile(path.join(dataDir, START_FILE), `${JSON.stringify(record)}\n`);
}

/** Null when no server that records its starts ran on this data; an unreadable record is an error. */
export function readServerStart(dataDir: string): ServerStartRecord | null {
  let text: string;
  try {
    text = readFileSync(path.join(dataDir, START_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return JSON.parse(text) as ServerStartRecord;
}
