// The generator: from a profile and a seed, the whole plan of operations, written before anything runs.
// Every operation states its expected effects on both channels and on the pages it touches, so the build can
// check each one as it ends. Reserved keys (pages and media with a known history) are scheduled by name.
import { randomOf } from './random.mjs';
import * as model from './plan-model.mjs';
import { placeEvents, RESERVED, NEW_PAGES } from './schedule.mjs';

export { RESERVED, NEW_PAGES };
export const PROBE_PAGES = Array.from({ length: 10 }, (_, i) => idOf(10 + i));
export const PROBE_REV = 1_000_000;
const LIVE_KINDS = {
  initial: 'content_publish',
  publish: 'content_publish',
  unpublish: 'unpublish',
  rollback: 'rollback_full',
  code: 'code_release',
};

function idOf(n) {
  return `p${String(n).padStart(5, '0')}`;
}

/** The site's pages: ids, folders, paths, sizes, and which carry an image. */
function pagesOf(profile, random) {
  return Array.from({ length: profile.pages }, (_, n) => {
    const folder = `s${String(Math.floor(n / profile.pagesPerFolder)).padStart(2, '0')}`;
    const paragraphs = random.longTail(profile.maxParagraphs);
    return { id: idOf(n), folder, path: `/${folder}/${idOf(n)}`, paragraphs, image: n < profile.imagePages };
  });
}

function newPage(id) {
  return { id, folder: 'sx', path: `/sx/${id}`, paragraphs: 1, image: true };
}

/** Pages the random edits may choose: not reserved, not probe pages, not added by the plan. */
function editablePool(pages) {
  const excluded = new Set([...Object.values(RESERVED), ...PROBE_PAGES]);
  return pages.map((page) => page.id).filter((id) => !excluded.has(id));
}

function pickDistinct(random, pool, count) {
  const chosen = new Set();
  while (chosen.size < Math.min(count, pool.length)) chosen.add(random.pick(pool));
  return [...chosen];
}

function nextRevision(state, id) {
  return state.folder.get(id).rev + 1;
}

/** The folder edits of a content operation: random pages plus a reserved or new page. */
function contentEdits(context, op) {
  const { random, state, pool, profile } = context;
  const ids = pickDistinct(random, pool, random.longTail(profile.maxPagesPerPublish));
  const edits = ids.map((id) => ({ id, rev: nextRevision(state, id) }));
  const reservedPage = { oldest: RESERVED.oldest, middle1: RESERVED.middle, middle2: RESERVED.middle }[op.event];
  const page = reservedPage ?? (op.event === 'republish' ? RESERVED.republished : null);
  if (page) edits.push({ id: page, rev: nextRevision(state, page) });
  if (op.event === 'head') edits.push({ id: NEW_PAGES.headOnly, rev: 1, page: newPage(NEW_PAGES.headOnly) });
  if (op.event === 'previewOnly')
    edits.push({ id: NEW_PAGES.previewOnly, rev: 1, page: newPage(NEW_PAGES.previewOnly) });
  return edits;
}

/** A few live pages the operation leaves alone, checked to be unchanged. */
function untouchedSample(context, touched) {
  const live = [...context.state.live.keys()].filter((id) => !touched.includes(id));
  return pickDistinct(context.random, live, 2);
}

function planPublish(context, op) {
  const { state } = context;
  op.edits = op.kind === 'initial' ? [] : contentEdits(context, op);
  model.applyEdits(state, op.edits);
  const own = op.kind === 'initial' ? [...state.folder.keys()] : op.edits.map((edit) => edit.id);
  op.publish = [...new Set([...own, ...state.pending])];
  model.publishPages(state, op.publish);
  const checked = op.kind === 'initial' ? op.publish.slice(0, 5) : op.publish;
  return [...checked, ...untouchedSample(context, op.publish)];
}

function planPreview(context, op) {
  op.edits = contentEdits(context, op);
  model.applyEdits(context.state, op.edits);
  for (const edit of op.edits) if (edit.id !== NEW_PAGES.previewOnly) context.state.pending.add(edit.id);
  return [];
}

function planUnpublish(context, op) {
  const reserved = { unpublishRep: RESERVED.republished, unpublishOnly: RESERVED.unpublished }[op.event];
  const live = context.pool.filter((id) => context.state.live.has(id) && !context.state.pending.has(id));
  op.unpublish = reserved ? [reserved] : pickDistinct(context.random, live, context.random.int(1, 3));
  model.unpublishPages(context.state, op.unpublish);
  return [...op.unpublish, ...untouchedSample(context, op.unpublish)];
}

/**
 * Live operations a rollback may return to: after the last reserved event, before the latest live one, and
 * not equivalent to live now (the same pages and code: the engine answers such a rollback with a no-op).
 */
function rollbackTargets(context) {
  const { liveOps, lastReserved, state } = context;
  const candidates = liveOps.filter((index) => index > lastReserved && index < state.lastLiveOp);
  return candidates.filter((index) => !model.sameAsLive(state, index)).slice(-3);
}

function planRollback(context, op) {
  op.rollbackTo = context.random.pick(rollbackTargets(context));
  model.rollbackTo(context.state, op.rollbackTo);
  return untouchedSample(context, []);
}

function planCode(context, op) {
  context.state.codeRev += 1;
  op.codeRev = context.state.codeRev;
  return untouchedSample(context, []);
}

const PLANNERS = {
  initial: planPublish,
  publish: planPublish,
  preview: planPreview,
  unpublish: planUnpublish,
  rollback: planRollback,
  code: planCode,
};
const PREVIEWING = new Set(['initial', 'publish', 'preview', 'code']);
const RESERVED_EVENTS = new Set(['oldest', 'middle1', 'middle2', 'unpublishRep', 'unpublishOnly', 'republish', 'head']);

/** One operation of the plan with its expected effects; updates the model. */
function planOne(context, op) {
  const depthBefore = context.state.depth;
  const checked = PLANNERS[op.kind](context, op);
  const movesLive = op.kind in LIVE_KINDS;
  if (movesLive) model.recordLive(context.state, op.index);
  if (movesLive) context.liveOps.push(op.index);
  if (RESERVED_EVENTS.has(op.event)) context.lastReserved = op.index;
  op.expect = {
    live: movesLive,
    preview: PREVIEWING.has(op.kind),
    liveKind: LIVE_KINDS[op.kind] ?? null,
    depthBefore,
    depthAfter: context.state.depth,
    pages: model.expectedPages(context.state, checked),
    livePages: context.state.live.size,
    codeRev: context.state.codeRev,
  };
  return op;
}

/**
 * A rollback without a valid target swaps kinds with the next plain publish before the head publish (counts
 * unchanged). When there is none, the plan cannot be made for this seed: it is refused, never changed.
 */
function fixRollback(context, sequence, index) {
  if (sequence[index].kind !== 'rollback' || rollbackTargets(context).length > 0) return;
  const head = sequence.findIndex((op) => op.event === 'head');
  const later = sequence.findIndex((op, j) => j > index && j < head && op.kind === 'publish' && !op.event);
  if (later < 0) throw new Error(`plan ${context.profile.name}: rollback ${index} has no target; try another seed`);
  sequence[later].kind = 'rollback';
  sequence[index].kind = 'publish';
}

/** Refuses a plan whose operation counts differ from the profile's mix. */
export function checkMix(profile, ops) {
  const counts = {};
  for (const op of ops) counts[op.kind] = (counts[op.kind] ?? 0) + 1;
  for (const [kind, wanted] of Object.entries(profile.mix)) {
    if ((counts[kind] ?? 0) !== wanted)
      throw new Error(`plan ${profile.name}: ${counts[kind] ?? 0} ${kind}, ${wanted} asked`);
  }
}

/** The plan: { seed, profile, pages, ops }. */
export function generatePlan(profile, seed) {
  const random = randomOf(`${seed}/plan`);
  const pages = pagesOf(profile, random.fork('pages'));
  const sequence = placeEvents(profile, random.fork('sequence'));
  const state = model.newModel(pages);
  const context = { random, state, profile, pool: editablePool(pages), liveOps: [], lastReserved: -1 };
  const ops = [];
  for (let index = 0; index < sequence.length; index++) {
    fixRollback(context, sequence, index);
    ops.push(planOne(context, { index, ...sequence[index] }));
  }
  checkMix(profile, ops);
  const policy = { checkpointPolicy: profile.checkpoint, measure: profile.measure };
  const finalLive = Object.fromEntries(state.live);
  return {
    seed,
    profile: profile.name,
    ...policy,
    pages,
    ops,
    depth: state.depth,
    livePages: state.live.size,
    finalLive,
  };
}
