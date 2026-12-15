// The order of operation kinds in a plan, and where the reserved events fall. Counts come from the profile
// (code releases, rollbacks, unpublishes, previews); content publishes fill the rest of the live depth.

/** Pages with a known history, requested by delivery scenarios and checked for correctness. */
export const RESERVED = {
  oldest: 'p00000', // its first image is listed only by the first content release
  middle: 'p00001', // one image of it is listed only by one release in the middle of the chain
  republished: 'p00002', // unpublished, then published again
  unpublished: 'p00003', // unpublished, never published again
};

/** Pages the plan adds: one only previewed, never published; one published by the last content publish. */
export const NEW_PAGES = { previewOnly: 'pv00001', headOnly: 'hd00001' };

/** Reserved events: the kind they need and where in the plan they go (a share of its length). */
const EVENTS = [
  { event: 'oldest', kind: 'publish', at: 0 },
  { event: 'unpublishRep', kind: 'unpublish', at: 0.3 },
  { event: 'unpublishOnly', kind: 'unpublish', at: 0.4 },
  { event: 'middle1', kind: 'publish', at: 0.5 },
  { event: 'middle2', kind: 'publish', at: 0.5 },
  { event: 'republish', kind: 'publish', at: 0.6 },
  { event: 'previewOnly', kind: 'preview', at: 0.7 },
];

function kindsOf(profile) {
  const { code, rollback, unpublish, preview } = profile.mix;
  const publish = profile.depth - 2 - code - rollback - unpublish;
  if (publish < 10) throw new Error(`profile ${profile.name}: depth ${profile.depth} leaves ${publish} publishes`);
  const counts = { code, rollback, unpublish, preview, publish };
  return Object.entries(counts).flatMap(([kind, count]) => Array.from({ length: count }, () => ({ kind })));
}

/** Moves an operation of `kind` (not yet given an event) to position `at`, swapping with it. */
function place(sequence, at, kind) {
  const free = (j) => sequence[j].kind === kind && !sequence[j].event;
  if (free(at)) return at;
  for (let distance = 1; distance < sequence.length; distance++) {
    for (const j of [at + distance, at - distance]) {
      if (j < 0 || j >= sequence.length || !free(j)) continue;
      [sequence[at], sequence[j]] = [sequence[j], sequence[at]];
      return at;
    }
  }
  throw new Error(`no ${kind} left to place at ${at}`);
}

/** The first position at or after `from` whose operation has no event yet. */
function freePosition(sequence, from) {
  let at = from;
  while (sequence[at].event) at += 1;
  return at;
}

/** Kinds that move live; only previews may follow the head publish. */
const MOVES_LIVE = new Set(['publish', 'unpublish', 'rollback', 'code']);

/**
 * The sequence with every live-moving operation after the head publish moved before it (kept in order), so
 * the head publish is the last live release: the head-only page and image are listed by the head only, and
 * every rollback still has live operations to return to. Counts are unchanged.
 */
function headLast(sequence, head) {
  const late = sequence.slice(head + 1).filter((op) => MOVES_LIVE.has(op.kind));
  const rest = sequence.filter((op, index) => !(index > head && MOVES_LIVE.has(op.kind)));
  const at = rest.indexOf(sequence[head]);
  return [...rest.slice(0, at), ...late, ...rest.slice(at)];
}

/** The kinds in order, `initial` first, reserved events placed, the last publish adding the head-only page. */
export function placeEvents(profile, random) {
  const sequence = random.shuffle(kindsOf(profile));
  for (const { event, kind, at } of EVENTS) {
    const position = place(sequence, freePosition(sequence, Math.round(at * (sequence.length - 1))), kind);
    sequence[position].event = event;
  }
  const head = sequence.findLastIndex((op) => op.kind === 'publish' && !op.event);
  sequence[head].event = 'head';
  return [{ kind: 'initial', event: null }, ...headLast(sequence, head)];
}
