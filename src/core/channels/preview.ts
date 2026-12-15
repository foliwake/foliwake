// `channels.preview`: rebuild the preview from the
// selected sources, through the same engine path as the CLI's and the admin's preview
// (src/operations/content-operation.ts). It needs `expect.preview`: the preview the caller
// saw. With `code`, the pages are compiled against a pushed commit, prepared on the server
// from its bundle; live code is not changed.
import path from 'node:path';

import { readPreviewPin } from '../../operations/content-operation.js';
import { createHash, randomBytes } from 'node:crypto';

import { bundleFile, checkoutFromBundle, keepBundleAs } from '../../operations/site-creation.js';
import { readdir, rm } from 'node:fs/promises';
import { refusal } from '../errors.js';
import { type Grant, requireGrant, requireSiteAccess } from '../grants.js';
import { executorOf } from '../operations/executor-of.js';
import { type OperationTable, openOperationTable } from '../operations/table.js';
import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import type { Handler } from '../operations/executor.js';
import type { Operation } from '../operations/schemas.js';
import type { CoreRuntime } from '../runtime.js';
import { scrubberFor } from '../scrub.js';
import { credentialedSite } from '../sites/settings.js';
import { outcomeOf } from './publisher-work.js';
import { type previewInput, previewWork } from './schemas.js';
import type { z } from 'zod';

const bundleDir = (stateDir: string): string => path.join(stateDir, 'preview-code');

export async function submitPreview(
  ctx: { runtime: CoreRuntime; grant: Grant | null },
  input: z.output<typeof previewInput>,
): Promise<Operation> {
  const site = await requireSiteAccess(ctx, input.site, 'preview');
  // Pushed code is prepared on the server: only who may prepare code may bring it (again when it runs).
  if (input.code) await requireSiteAccess(ctx, input.site, 'code.prepare');
  if (!ctx.runtime.runContent)
    throw refusal('PREVIEW_UNAVAILABLE', 'refused', 'This server does not build previews through core.');
  const settings = await ctx.runtime.siteSettings(site.id);
  // Under one lock per site: bundles no unfinished preview names are reclaimed (a crash, a refused or
  // repeated request left them), this one is kept, and the operation accepted; nothing can fall between.
  return withFileLock(path.join(settings.stateDir, 'preview-code.lock'), async () => {
    const table = await openOperationTable(settings.dbPath);
    let kept: string | null = null;
    try {
      const inUse = new Set(
        table
          .unfinished(site.id)
          .filter((row) => row.operation.kind === 'preview')
          .map((row) => (row.input as { code?: { bundleId?: string } | null }).code?.bundleId),
      );
      const stored = await readdir(path.dirname(bundleFile(bundleDir(settings.stateDir), 'x'))).catch(
        () => [] as string[],
      );
      for (const name of stored)
        if (name.endsWith('.bundle') && !inUse.has(name.slice(0, -'.bundle'.length)))
          await rm(path.join(path.dirname(bundleFile(bundleDir(settings.stateDir), 'x')), name), { force: true });
      // Kept under its hash until the work cloned it: the stored input names the hash, not the bytes.
      // Each operation its own bundle file, so no other request's end deletes what this one has still to read.
      // With a retry key the name follows from the key and the bytes: the same request names the same file.
      if (input.code) {
        const bytes = Buffer.from(input.code.bundle, 'base64');
        kept = input.idempotencyKey
          ? createHash('sha256').update(`${input.idempotencyKey}\0`).update(bytes).digest('hex')
          : randomBytes(32).toString('hex');
        await keepBundleAs(bundleDir(settings.stateDir), kept, bytes);
      }
      const code = input.code && kept ? { commit: input.code.commit, bundleId: kept } : null;
      const work = previewWork.parse({ site: site.id, pages: input.pages, expect: input.expect, code });
      const operation = await executorOf(ctx.runtime).submit({
        runtime: ctx.runtime,
        grant: requireGrant(ctx.grant),
        site,
        kind: 'preview',
        input: work,
        idempotencyKey: input.idempotencyKey ?? null,
      });
      // A repeated request answers its earlier operation: if that one is over, its bundle is not needed.
      if (kept && !['queued', 'running'].includes(operation.state) && !inUse.has(kept))
        await rm(bundleFile(bundleDir(settings.stateDir), kept), { force: true });
      return operation;
    } catch (error) {
      if (kept && !inUseNow(table, site.id, kept))
        await rm(bundleFile(bundleDir(settings.stateDir), kept), { force: true });
      throw error;
    } finally {
      table.close();
    }
  }).catch((error: unknown) => {
    throw error instanceof FileLockBusy
      ? refusal('PREVIEW_BUSY', 'busy', 'Another preview of this site is being accepted; try again.')
      : error;
  });
}

function inUseNow(table: OperationTable, site: string, hash: string): boolean {
  return table
    .unfinished(site)
    .some(
      (row) =>
        row.operation.kind === 'preview' &&
        (row.input as { code?: { bundleId?: string } | null }).code?.bundleId === hash,
    );
}

/** Why the pushed code was not prepared: the engine's code and its reason (scrubbed), as `code prepare` says it. */
function notPrepared(prepared: { code?: string | null; message?: string | null }, scrub: (text: string) => string) {
  const reason = prepared.message ? `: ${scrub(prepared.message)}` : '.';
  return refusal(prepared.code ?? 'CODE_PREPARE_FAILED', 'refused', `The pushed code could not be prepared${reason}`);
}

/** Marks the precommit refusal of a preview whose expected preview moved on while it was built. */
const MOVED_ON = 'foliwake: the preview moved on';

export const previewHandler: Handler = async (work) => {
  const input = previewWork.parse(work.input);
  const site = await credentialedSite(work.runtime, work.site.id);
  const scrub = scrubberFor(work.site.privateValues);
  try {
    const current = await readPreviewPin(site);
    if (current === undefined)
      throw refusal('PREVIEW_UNREADABLE', 'unavailable', 'The current preview of this site cannot be read; try again.');
    if (current !== input.expect.preview)
      throw refusal(
        'PREVIEW_CHANGED',
        'conflict',
        'The preview changed since you read it; read it again and preview again.',
      );
    let compilationCode: string | null = null;
    if (input.code) {
      work.stage('preparing-code');
      // One checkout and preparation of a site at a time: another preview's would replace this checkout.
      compilationCode = await withFileLock(
        path.join(site.stateDir, 'checkout.lock'),
        async () => {
          await checkoutFromBundle({
            codeRoot: site.codeRoot,
            bundle: bundleFile(bundleDir(site.stateDir), input.code!.bundleId),
            commit: input.code!.commit,
            repository: site.repository,
          });
          const publisher = await work.runtime.openPublisher(site.id, {});
          try {
            const prepared = await publisher.prepareCode({ rev: input.code!.commit, requestedBy: work.principal });
            if (prepared.state !== 'done' || !prepared.codeRelease) throw notPrepared(prepared, scrub);
            const live = (await publisher.status()).live;
            return prepared.codeRelease !== live?.code_release ? prepared.codeRelease : null;
          } finally {
            publisher.close();
          }
        },
        { waitMs: 120_000 },
      );
    }
    work.stage('validating');
    const outcome = await work.runtime.runContent!(site.id, {
      kind: 'preview',
      pages: input.pages,
      requestedBy: work.principal,
      wait: true,
      compilationCode,
      linkIntent: (db, intent) => work.linkIntent(db, intent.operation_id),
      // The expectation holds at the commit itself: right before the preview CAS (and again after a rebase).
      precommit: async () => {
        if ((await readPreviewPin(site)) !== input.expect.preview) throw new Error(MOVED_ON);
      },
    });
    // The publisher refused before its CAS: nothing was committed, so a definite failure (not `unknown`).
    if (outcome.result.code === 'PUBLISH_PRECOMMIT_REJECTED' && (outcome.result.message ?? '').includes(MOVED_ON))
      return {
        outcome: {
          state: 'failed',
          error: refusal(
            'PREVIEW_CHANGED',
            'conflict',
            'The preview changed while this one was built; read it again and preview again.',
          ).coreError,
        },
      };
    const settled = outcomeOf(outcome.result, scrub, { warnings: outcome.warnings.map(scrub) });
    if (settled.state !== 'succeeded' || !outcome.refresh) return { outcome: settled };
    const delivery =
      outcome.refresh.state === 'pending'
        ? { state: 'pending' as const, reason: scrub(outcome.refresh.reason ?? 'not finished') }
        : { state: outcome.refresh.state === 'done' ? ('done' as const) : ('not_required' as const) };
    return { outcome: { ...settled, delivery } };
  } finally {
    if (input.code)
      await rm(bundleFile(bundleDir(site.stateDir), input.code.bundleId), { force: true }).catch(() => {});
  }
};
