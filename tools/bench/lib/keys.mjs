// The reserved keys of a built run, resolved from its plan and its series: each one a URL path on live and the
// answer its known history requires (a page's revision marker, an image, or 404). Media URLs are the engine's
// own (`/media/<sha256>.<ext>` of the processed image), recorded by the build when it checked the page; an
// image answer must be exactly the bytes its address names. A reserved key that was never recorded is an error.
import { createHash } from 'node:crypto';

import { markerOf } from './content.mjs';
import { NEW_PAGES, RESERVED } from './generate.mjs';
import { readLines } from './series.mjs';

function mediaOf(records, id, rev) {
  for (const record of records) {
    const found = record.media?.[`${id}@${rev}`];
    if (found?.length) return found[0];
  }
  return null;
}

/** The revision the event `event` gave page `id`. */
function revisionAt(plan, event, id) {
  const op = plan.ops.find((candidate) => candidate.event === event);
  return op?.edits?.find((edit) => edit.id === id)?.rev ?? null;
}

function neverPublished(seed) {
  return `/media/${createHash('sha256').update(`${seed}/never-published`).digest('hex')}.png`;
}

/** A plain live page (not reserved, not a probe page) with its final revision. */
function plainPage(ctx) {
  const id = 'p00500' in ctx.plan.finalLive ? 'p00500' : Object.keys(ctx.plan.finalLive).at(-1);
  return {
    name: 'plain-page',
    path: ctx.pathOf.get(id),
    expect: { status: 200, marker: markerOf(id, ctx.plan.finalLive[id]) },
  };
}

/** An image key: its address names its bytes (`/media/<sha256>.<ext>`); a missing one fails the run. */
function image(name, path) {
  if (!path) throw new Error(`reserved key ${name} was never recorded: the build did not see its image`);
  return { name, path, expect: { status: 200, type: 'image/' } };
}

/** [{ name, path, expect }] for the final state of the run, from its plan and its operation records. */
export function resolveKeys(ctx, records) {
  const page = (name, id, rev) => ({
    name,
    path: ctx.pathOf.get(id),
    expect: { status: 200, marker: markerOf(id, rev) },
  });
  const absent = (name, path) => ({ name, path, expect: { status: 404 } });
  const middleRev = revisionAt(ctx.plan, 'middle1', RESERVED.middle);
  return [
    image('oldest-only-media', mediaOf(records, RESERVED.oldest, 1)),
    image('middle-only-media', mediaOf(records, RESERVED.middle, middleRev)),
    image('head-only-media', mediaOf(records, NEW_PAGES.headOnly, 1)),
    page('head-only-page', NEW_PAGES.headOnly, 1),
    absent('never-published-media', neverPublished(ctx.seed)),
    absent('preview-only-page', ctx.pathOf.get(NEW_PAGES.previewOnly)),
    absent('unpublished-page', ctx.pathOf.get(RESERVED.unpublished)),
    page('republished-page', RESERVED.republished, revisionAt(ctx.plan, 'republish', RESERVED.republished)),
    plainPage(ctx),
  ];
}

/** Every reserved key of the run; refuses when one of them cannot be resolved. */
export async function reservedKeys(ctx) {
  const records = (await readLines(ctx.files.series)).filter((record) => record.type === 'op');
  return resolveKeys(ctx, records);
}

/** The SHA-256 a media address names (`/media/<sha256>.<ext>`), or null. */
const digestOf = (path) => /^\/media\/([0-9a-f]{64})\.[a-z]+$/.exec(path)?.[1] ?? null;

/** Whether a response is the answer the key's history requires. */
export function correct(key, response) {
  if (response.status !== key.expect.status) return false;
  if (key.expect.marker) return response.body.toString('utf8').includes(key.expect.marker);
  if (key.expect.type && !String(response.headers['content-type'] ?? '').startsWith(key.expect.type)) return false;
  const named = digestOf(key.path);
  if (key.expect.type && named) return createHash('sha256').update(response.body).digest('hex') === named;
  return !key.expect.type;
}
