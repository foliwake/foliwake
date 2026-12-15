// After every operation: its expected effects, planned in advance, checked against both references and the
// delivered pages. A mismatch stops the build with the evidence kept (the caller writes it).
import { markerOf } from './content.mjs';
import { request, textOf } from './http.mjs';

const MEDIA_SRC = /<img [^>]*src="(\/media\/[0-9a-f]{64}\.[a-z]+)"/g;

/** The fields of a reference the series keeps. */
export function liveRecord(live) {
  if (!live) return null;
  return {
    generation: live.generation,
    siteRelease: live.site_release,
    contentRelease: live.content_release,
    codeRelease: live.code_release,
    committedAt: live.committed_at,
    kind: live.operation_kind,
  };
}

export function previewRecord(preview) {
  return preview ? { generation: preview.generation, siteRelease: preview.site_release } : null;
}

function checkLive(op, before, after, main, problems) {
  const expect = op.expect;
  if (!expect.live) {
    if (after.live?.site_release !== before.live?.site_release) problems.push('live moved; it should not have');
    return;
  }
  if (after.live.generation !== before.live.generation + 1) problems.push('live generation did not advance by one');
  if (after.live.parent !== before.live.site_release) problems.push("the new live head's parent is not the old head");
  if (after.live.operation_kind !== expect.liveKind) problems.push(`live kind ${after.live.operation_kind}`);
  if (after.live.operation !== main.result?.operationId) problems.push('live names another operation');
  if (after.live.generation !== expect.depthAfter)
    problems.push(`depth ${after.live.generation}, planned ${expect.depthAfter}`);
}

function checkPreview(op, before, after, problems) {
  const was = before.preview?.generation ?? 0;
  const now = after.preview?.generation ?? 0;
  if (op.expect.preview && now <= was) problems.push('preview did not advance');
  if (!op.expect.preview && now !== was) problems.push('preview moved; it should not have');
}

function checkReleases(ctx, op, before, after, problems) {
  if (op.kind === 'rollback') {
    const target = ctx.liveOf.get(op.rollbackTo);
    if (after.live.content_release !== target.contentRelease) problems.push('rollback: content is not the target');
    if (after.live.code_release !== target.codeRelease) problems.push('rollback: code is not the target');
  }
  if (op.kind === 'code') {
    if (after.live.code_release === before.live.code_release) problems.push('code release: live code unchanged');
    if (after.live.content_release !== before.live.content_release) problems.push('code release: content changed');
  }
}

/** Requests each checked page on live: its revision marker, or 404 when it must be absent; its images. */
async function checkPages(ctx, op, problems) {
  const media = {};
  for (const [id, rev] of Object.entries(op.expect.pages)) {
    const response = await request(ctx.port, `${ctx.liveBase}${ctx.pathOf.get(id)}`);
    const body = textOf(response);
    if (rev === 0 && response.status !== 404) problems.push(`${id}: HTTP ${response.status}, expected 404`);
    if (rev === 0) continue;
    if (response.status !== 200 || !body.includes(markerOf(id, rev))) {
      problems.push(`${id}: HTTP ${response.status}, expected revision ${rev}`);
      continue;
    }
    const sources = [...body.matchAll(MEDIA_SRC)].map((match) => match[1]);
    if (sources.length) media[`${id}@${rev}`] = sources;
  }
  return media;
}

/** The checks of `op` given the site status before and after it: { problems, media }. */
export async function checkOp(ctx, op, before, after, main) {
  const problems = [];
  checkLive(op, before, after, main, problems);
  checkPreview(op, before, after, problems);
  checkReleases(ctx, op, before, after, problems);
  const media = await checkPages(ctx, op, problems);
  return { problems, media };
}
