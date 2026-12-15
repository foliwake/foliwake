// The generator's model of the site while it writes the plan: the project folder (what a push sends), the
// live pages, the live code, the live depth (the live reference's generation), and the live state after every
// operation that moved live, so a rollback's expected result is known before anything runs.

/** A fresh model: the folder holds every page at revision 1, live is the site as `sites.create` left it. */
export function newModel(pages) {
  const folder = new Map(pages.map((page) => [page.id, { page, rev: 1 }]));
  return {
    folder,
    live: new Map(),
    codeRev: 0,
    depth: 1,
    pending: new Set(),
    states: new Map(),
    lastLiveOp: null,
  };
}

/** Applies folder edits: each { id, rev, page? } sets a page's revision (a new page brings its definition). */
export function applyEdits(model, edits) {
  for (const edit of edits) {
    const known = model.folder.get(edit.id);
    model.folder.set(edit.id, { page: edit.page ?? known.page, rev: edit.rev });
  }
}

/** Live after the operation at `index` moved it; remembered for later rollbacks. */
export function recordLive(model, index) {
  model.depth += 1;
  model.lastLiveOp = index;
  model.states.set(index, { live: new Map(model.live), codeRev: model.codeRev });
}

/** Publishes `ids` at their folder revisions. */
export function publishPages(model, ids) {
  for (const id of ids) model.live.set(id, model.folder.get(id).rev);
  for (const id of ids) model.pending.delete(id);
}

/** Takes `ids` off live. */
export function unpublishPages(model, ids) {
  for (const id of ids) model.live.delete(id);
}

/** Whether live after the operation at `index` was the same pages at the same revisions, on the same code. */
export function sameAsLive(model, index) {
  const state = model.states.get(index);
  if (!state || state.codeRev !== model.codeRev || state.live.size !== model.live.size) return false;
  for (const [id, rev] of state.live) if (model.live.get(id) !== rev) return false;
  return true;
}

/** Live becomes what it was after the operation at `target`. */
export function rollbackTo(model, target) {
  const state = model.states.get(target);
  if (!state) throw new Error(`no live state after operation ${target}`);
  model.live = new Map(state.live);
  model.codeRev = state.codeRev;
}

/** The expected page outcomes for `ids`: { id: revision on live, or 0 when it must be absent }. */
export function expectedPages(model, ids) {
  return Object.fromEntries(ids.map((id) => [id, model.live.get(id) ?? 0]));
}

/** The folder state after replaying `ops` (the plan's operations before some index) on `pages`. */
export function folderAfter(pages, ops) {
  const model = newModel(pages);
  for (const op of ops) applyEdits(model, op.edits ?? []);
  return model.folder;
}
