// Executes one planned operation through the server's API, the way a signed-in user's CLI does it:
// a content change is a push of the project's pages (a sync), a preview of them, and a publish of the
// chosen pages; a code release is a preview with the new code and `code.release`. Returns the steps, in
// order, and the main step (the one that moves live, or the preview for a preview-only operation).
import { pushFilesOf } from './content.mjs';
import { applyEdits } from './plan-model.mjs';
import { codeOf, commitCode } from './project.mjs';
import { failedStep, runStep } from './steps.mjs';

/** Runs a step and refuses one that did not succeed. */
async function step(ctx, name, submit) {
  const record = await runStep(ctx.core, name, submit);
  ctx.steps.push(record);
  if (record.state !== 'succeeded') throw failedStep(record);
  return record;
}

const status = (ctx) => ctx.core.call('sites.status', { site: ctx.site });

/** The project's pages to the site's cli-push source, then its sync. */
async function push(ctx) {
  const { sources } = await ctx.core.call('sources.list', { site: ctx.site });
  const source = sources.find((candidate) => candidate.plugin === 'cli-push');
  if (!source) throw new Error(`site ${ctx.site} has no cli-push source`);
  const files = pushFilesOf(ctx.seed, ctx.folder);
  const input = { site: ctx.site, source: source.id, files, expect: { selected: source.selected?.snapshot ?? null } };
  return step(ctx, 'sync', () => ctx.core.call('sources.push', input));
}

/** A full preview (pages: null), with new code when `code` is given. */
async function preview(ctx, code) {
  const before = await status(ctx);
  const input = { site: ctx.site, pages: null, expect: { preview: before.preview?.site_release ?? null } };
  if (code) input.code = code;
  return step(ctx, 'preview', () => ctx.core.call('channels.preview', input));
}

async function publishOp(ctx, op) {
  applyEdits(ctx, op.edits);
  await push(ctx);
  const previewed = await preview(ctx, null);
  const input = { site: ctx.site, pages: op.publish, expect: { preview: previewed.result.siteRelease } };
  return step(ctx, 'publish', () => ctx.core.call('channels.publish', input));
}

async function previewOp(ctx, op) {
  applyEdits(ctx, op.edits);
  await push(ctx);
  return preview(ctx, null);
}

async function unpublishOp(ctx, op) {
  const live = (await status(ctx)).live.site_release;
  const input = { site: ctx.site, pages: op.unpublish, expect: { live } };
  return step(ctx, 'unpublish', () => ctx.core.call('channels.unpublish', input));
}

async function rollbackOp(ctx, op) {
  const target = ctx.liveOf.get(op.rollbackTo);
  if (!target) throw new Error(`no recorded live release for operation ${op.rollbackTo}`);
  const live = (await status(ctx)).live.site_release;
  const input = { site: ctx.site, to: target.siteRelease, expect: { live } };
  return step(ctx, 'rollback', () => ctx.core.call('channels.rollback', input));
}

async function codeOp(ctx, op) {
  await commitCode(ctx.project, op.codeRev);
  const code = await codeOf(ctx.project);
  await preview(ctx, code);
  const after = await status(ctx);
  const prepared = after.previewVersion?.prepared_for_code;
  if (!prepared) throw new Error('the code preview prepared no code release');
  ctx.codeRelease = { codeRelease: prepared, sourceRevision: `git:${code.commit}` };
  const input = {
    site: ctx.site,
    code: prepared,
    expect: { live: after.live.site_release },
    sourceRevision: code.commit,
  };
  return step(ctx, 'code.release', () => ctx.core.call('code.release', input));
}

const EXECUTORS = {
  initial: publishOp,
  publish: publishOp,
  preview: previewOp,
  unpublish: unpublishOp,
  rollback: rollbackOp,
  code: codeOp,
};

/** Runs `op`; `ctx.steps` collects every step, also those before a failure. Returns the main step. */
export function executeOp(ctx, op) {
  ctx.steps = [];
  return EXECUTORS[op.kind](ctx, op);
}
