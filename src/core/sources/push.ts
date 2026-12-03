// `sources.push`: the pages of a project folder into
// the site's `cli-push` source, then its sync: the push becomes a snapshot and is selected
// like a Drive or Git source.
//
// A push is refused (PUSH_BUSY, retryable) while a sync of its source is unfinished: the version
// that sync reads stays current and is never pruned under it, however long it runs. Under a short
// lock: the retry key (it stands for the whole request: the same key with other files is
// IDEMPOTENCY_CONFLICT, checked before anything is written), that check, the selection the caller
// saw, pruning, the new immutable version and the acceptance of its sync.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { prunePushes, storePush } from '../../operations/pushed-content.js';
import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import { CLI_PUSH_ID } from '../../sources/cli-push/index.js';
import { findSource, readSelection } from '../../sources/snapshots.js';
import { refusal } from '../errors.js';
import type { Grant } from '../grants.js';
import { requireGrant, requireSiteAccess } from '../grants.js';
import { executorOf } from '../operations/executor-of.js';
import type { Operation } from '../operations/schemas.js';
import { openOperationTable } from '../operations/table.js';
import type { CoreRuntime } from '../runtime.js';
import type { z } from 'zod';
import { refuseDisabled } from './disabled.js';
import type { pushInput } from './push-schema.js';

const digestOf = (input: z.output<typeof pushInput>): string => {
  const hash = createHash('sha256');
  for (const file of [...input.files].sort((a, b) => (a.path < b.path ? -1 : 1))) hash.update(`${file.path}\0${file.data}\0`);
  return hash.digest('hex');
};

export async function pushPages(ctx: { runtime: CoreRuntime; grant: Grant | null }, input: z.output<typeof pushInput>): Promise<Operation> {
  const site = await requireSiteAccess(ctx, input.site, 'preview');
  const settings = await ctx.runtime.siteSettings(site.id);
  const source = findSource(settings, input.source);
  if (source.plugin !== CLI_PUSH_ID) throw refusal('SOURCE_NOT_PUSHED', 'refused', 'This source is not filled by pushes from a project folder.');
  refuseDisabled(source);
  const root = path.resolve(source.configDir, String(source.settings.root));
  const base = path.dirname(root);
  const digest = digestOf(input);
  const keyFile = input.idempotencyKey ? path.join(base, 'keys', `${createHash('sha256').update(input.idempotencyKey).digest('hex')}.json`) : null;
  return withFileLock(path.join(base, 'push.lock'), async () => {
    const table = await openOperationTable(settings.dbPath);
    try {
      // The retry key first, before anything changes: the same request answers its sync again.
      if (keyFile) {
        const earlier = await readFile(keyFile, 'utf8').then((text) => JSON.parse(text) as { digest: string; operation: string }, () => null);
        if (earlier && earlier.digest !== digest) throw refusal('IDEMPOTENCY_CONFLICT', 'conflict', 'This idempotency key was used for another request.');
        const row = earlier && table.get(site.id, earlier.operation);
        if (row) return row.operation;
      }
      const reading = table.unfinished(site.id).some((row) => row.operation.kind === 'sync' && syncReads(row.input, source.id));
      if (reading) throw refusal('PUSH_BUSY', 'busy', 'The previous push of this source is still being read; try again when its sync has finished.');
      const selected = (await readSelection(settings, source.id))?.snapshot ?? null;
      if (selected !== input.expect.selected) throw refusal('PUSH_SELECTION_CHANGED', 'conflict', 'Another push or sync of this source came first; read the selected snapshot again.');
      await prunePushes(root); // no sync reads a version now
      await storePush(root, input.files.map((file) => ({ path: file.path, bytes: Buffer.from(file.data, 'base64') })), digest);
      const accepted = await executorOf(ctx.runtime).submit({ runtime: ctx.runtime, grant: requireGrant(ctx.grant), site, kind: 'sync', input: { site: site.id, target: { source: source.id } }, idempotencyKey: null });
      if (keyFile) {
        await mkdir(path.dirname(keyFile), { recursive: true });
        await writeFile(keyFile, JSON.stringify({ digest, operation: accepted.id }));
      }
      return accepted;
    } finally {
      table.close();
    }
  }).catch((error: unknown) => {
    throw error instanceof FileLockBusy ? refusal('PUSH_BUSY', 'busy', 'Another push of this source is being stored; try again.') : error;
  });
}

/** Whether a sync's input reads this source (it names it, or every source). */
function syncReads(input: unknown, source: string): boolean {
  const target = (input as { target?: { source?: string; all?: boolean } } | null)?.target;
  return target?.all === true || target?.source === source;
}
