// What the editor integration of a site still has to do with a source. Its connections file is read where `foliwake
// server` keeps it, beside the configuration. A connection of another file (`integration serve --connections`) is not
// known here; its commands are, and a running integration refuses to read a source taken out for good.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { CONNECTIONS_FILE, MAX_COMMAND_DEADLINE_SECONDS } from '../../integration/config.js';
import { TERMINAL_STATES } from '../../integration/store.js';
import type { CredentialedSite } from '../../sites/config.js';
import { SourceError } from '../../sources/config.js';
import { hasTable, isRecord } from '../../sources/identity-read.js';
import { readingState } from '../../sources/state-db.js';

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const message = `${CONNECTIONS_FILE} is not valid JSON, so whether the editor integration reads the source is not known.`;
    throw new SourceError('SOURCE_CONFIG_INVALID', message, message);
  }
}

/** The IDs of the connections that name the source of the site. Throws when the file cannot be read as JSON. */
export async function connectionsTo({ configFile, id }: CredentialedSite, source: string): Promise<string[]> {
  const file = path.join(path.dirname(configFile), CONNECTIONS_FILE);
  if (!existsSync(file)) return [];
  const raw = parsed(await readFile(file, 'utf8'));
  const connections = isRecord(raw) && Array.isArray(raw.connections) ? raw.connections.filter(isRecord) : [];
  return connections.filter((one) => one.site === id && one.sourceId === source).map((one) => String(one.id));
}

/**
 * The kinds of the integration's commands for this site that are not at their end. One older than any deadline is not
 * waited for: its integration is gone, and it does nothing but fail when it comes back.
 */
export async function unfinishedCommands({ stateDir }: CredentialedSite, now: Date): Promise<string[]> {
  const since = new Date(now.getTime() - MAX_COMMAND_DEADLINE_SECONDS * 1000).toISOString();
  return readingState(path.join(stateDir, 'integration.db'), async (db) => {
    if (!hasTable(db, 'commands')) return [];
    const rows = db.prepare('SELECT kind, state FROM commands WHERE created_at > ?').all(since);
    const isOpen = (state: unknown): boolean => ![...TERMINAL_STATES].some((end) => end === state);
    return [...new Set(rows.filter((row) => isOpen(row.state)).map((row) => String(row.kind)))].sort();
  });
}
