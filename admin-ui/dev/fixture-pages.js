// @ts-check
// FIXTURE Pages API (`pages.tree`, `pages.list`, `pages.search`, `channels.changes` with `select`) over a
// list of pages in the release view's shape, for UI development, browser tests and screenshots. It follows
// docs/contracts/pages-api.md and the server's folder rules (src/core/pages/folders.ts, select.ts) on a
// small scale; it is not the server. No engine, bucket or source is read.

const ROOT = '/';

/** @param {string} path */
const parentOf = (path) => {
  const cut = path.lastIndexOf('/');
  return cut <= 0 ? ROOT : path.slice(0, cut);
};
/** @param {string} path */
const labelOf = (path) => (path === ROOT ? ROOT : path.slice(path.lastIndexOf('/') + 1));
/** @param {string} path @param {string} folder */
const isWithin = (path, folder) => folder === ROOT || path === folder || path.startsWith(`${folder}/`);
/** @param {{ path: string }} a @param {{ path: string }} b */
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * A release-view page as the Pages API answers it.
 * @param {any} page @param {Set<string>} folderPaths
 */
function answerOf(page, folderPaths) {
  const shared = page.shared?.slot ?? null;
  return {
    id: page.pageId,
    path: page.path,
    title: page.title ?? null,
    folder: folderOf(page.path, folderPaths),
    status: page.state,
    publishable: Boolean(page.selectable),
    edited: Boolean(page.edited),
    dataUpdated: Boolean(page.dataUpdated),
    livePath: page.livePath ?? null,
    source: page.source ?? null,
    shared,
    links: page.links ?? { preview: null, live: null },
  };
}

/** Folders are the parents of pages (a page whose path holds other pages is that folder's own page). */
function folderPathsOf(/** @type {any[]} */ pages) {
  const paths = new Set([ROOT]);
  for (const page of pages) {
    for (let folder = parentOf(page.path); folder !== ROOT; folder = parentOf(folder)) paths.add(folder);
  }
  return paths;
}

/** @param {string} path @param {Set<string>} folderPaths */
const folderOf = (path, folderPaths) => (folderPaths.has(path) && path !== ROOT ? path : parentOf(path));

/** Pages of the release view with the folder each is listed in. @param {any[]} pages */
export function withFolders(pages) {
  const paths = folderPathsOf(pages);
  return pages.map((page) => ({ ...page, folder: folderOf(page.path, paths) }));
}

/** @param {any[]} answers @param {Set<string>} paths */
function folderIndex(answers, paths) {
  /** @type {Map<string, any>} */
  const nodes = new Map();
  for (const path of paths) {
    const summary = {
      path,
      label: labelOf(path),
      pages: 0,
      toPublish: 0,
      notLive: 0,
      edited: 0,
      dataUpdated: 0,
      children: { folders: 0, pages: 0 },
    };
    nodes.set(path, { summary, folders: /** @type {string[]} */ ([]), pages: /** @type {any[]} */ ([]) });
  }
  for (const path of [...paths].sort()) if (path !== ROOT) nodes.get(parentOf(path)).folders.push(path);
  for (const answer of answers) {
    nodes.get(answer.folder).pages.push(answer);
    for (let folder = answer.folder; ; folder = parentOf(folder)) {
      const s = nodes.get(folder).summary;
      s.pages += 1;
      if (answer.publishable) s.toPublish += 1;
      if (answer.status === 'new') s.notLive += 1;
      if (answer.edited) s.edited += 1;
      if (answer.dataUpdated) s.dataUpdated += 1;
      if (folder === ROOT) break;
    }
  }
  for (const node of nodes.values()) {
    node.pages.sort((/** @type {any} */ a, /** @type {any} */ b) =>
      a.path === node.summary.path ? -1 : b.path === node.summary.path ? 1 : byPath(a, b),
    );
    node.summary.children = { folders: node.folders.length, pages: node.pages.length };
  }
  return nodes;
}

export class FixturePagesError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * The Pages API over `pages` (release-view shape) of one preview and live release.
 * @param {{ pages: any[], preview: string | null, live: string | null }} release
 */
export function fixturePages(release) {
  const paths = folderPathsOf(release.pages);
  const answers = release.pages.map((p) => answerOf(p, paths)).sort(byPath);
  const nodes = folderIndex(answers, paths);
  const releases = { preview: release.preview, live: release.live, editsKnown: true, dataKnown: true };
  const summary = (/** @type {string} */ path) => nodes.get(path).summary;
  const ancestorsOf = (/** @type {string} */ folder) => {
    const out = [];
    for (let path = folder; path !== ROOT; path = parentOf(path)) out.push(path);
    return out;
  };
  const aboveAll = (/** @type {any[]} */ pages) =>
    [...new Set(pages.flatMap((p) => ancestorsOf(p.folder)))].sort().map(summary);

  /** @param {any} input */
  function checkPreview(input) {
    if (input.preview && input.preview !== release.preview)
      throw new FixturePagesError(409, 'PREVIEW_CHANGED', 'The preview changed since it was read.');
  }

  /** @param {any[]} list @param {any} input @param {number} max */
  function pageOf(list, input, max) {
    const limit = Math.min(Number(input.limit ?? 50), max);
    const start = input.cursor ? Number(input.cursor) : 0;
    const slice = list.slice(start, start + limit);
    return { slice, cursor: start + limit < list.length ? String(start + limit) : null };
  }

  /** @param {any} input */
  function tree(input) {
    checkPreview(input);
    const node = nodes.get(input.path);
    if (!node) throw new FixturePagesError(404, 'FOLDER_UNKNOWN', 'There is no such folder in this preview.');
    const { slice, cursor } = pageOf(node.pages, { ...input, limit: input.limit ?? 100 }, 500);
    const answer = { ...releases, folder: node.summary, folders: node.folders.map(summary), pages: slice, cursor };
    if (input.path !== ROOT || input.cursor) return answer;
    const attention = answers.filter((p) => p.publishable || p.edited || p.dataUpdated);
    return {
      ...answer,
      attention: { total: attention.length, pages: attention.slice(0, 500), folders: aboveAll(attention) },
    };
  }

  /** @param {any} input */
  function list(input) {
    checkPreview(input);
    const keep = {
      toPublish: (/** @type {any} */ p) => p.publishable,
      notLive: (/** @type {any} */ p) => p.status === 'new',
      edited: (/** @type {any} */ p) => p.edited,
      dataUpdated: (/** @type {any} */ p) => p.dataUpdated,
      attention: (/** @type {any} */ p) => p.publishable || p.edited || p.dataUpdated,
    }[/** @type {'toPublish'} */ (input.filter)];
    const kept = answers.filter((p) => (!keep || keep(p)) && (!input.source || p.source === input.source));
    const { slice, cursor } = pageOf(kept, input, 500);
    return { ...releases, total: kept.length, pages: slice, cursor };
  }

  /** @param {any} input */
  function search(input) {
    checkPreview(input);
    const q = String(input.q ?? '').toLowerCase();
    const hits = answers.filter(
      (p) =>
        (!input.source || p.source === input.source) &&
        (p.path.toLowerCase().includes(q) || (p.title ?? '').toLowerCase().includes(q)),
    );
    const pages = hits.slice(0, Math.min(Number(input.limit ?? 50), 200));
    return { ...releases, total: hits.length, pages, folders: aboveAll(pages) };
  }

  /** The nearest named folder around `page` decides (src/core/pages/select.ts). @param {any} page @param {Map<string, boolean>} rules */
  function takenIn(page, rules) {
    for (let folder = page.folder; ; folder = parentOf(folder)) {
      const rule = rules.get(folder);
      if (rule !== undefined) return rule;
      if (folder === ROOT) return false;
    }
  }

  /** @param {any} input */
  function changes(input) {
    checkPreview(input);
    const select = input.select ?? {};
    const byId = new Map(answers.map((p) => [p.id, p]));
    for (const folder of [...(select.folders ?? []), ...(select.excludeFolders ?? [])]) {
      if (!nodes.has(folder))
        throw new FixturePagesError(404, 'FOLDER_UNKNOWN', 'There is no such folder in this preview.');
    }
    const rules = new Map((select.excludeFolders ?? []).map((/** @type {string} */ f) => [f, false]));
    for (const folder of select.folders ?? []) rules.set(folder, true);
    const excluded = new Set(select.exclude ?? []);
    /** @type {Map<string, any>} */
    const chosen = new Map();
    for (const id of select.pages ?? []) {
      const page = byId.get(id);
      if (!page || page.status === 'live-only')
        throw new FixturePagesError(400, 'PAGE_NOT_IN_PREVIEW', 'A selected page is not in this preview.');
      chosen.set(id, page);
    }
    for (const folder of select.folders ?? []) {
      for (const page of answers)
        if (page.publishable && isWithin(page.folder, folder) && takenIn(page, rules)) chosen.set(page.id, page);
    }
    const selected = [...chosen.values()].filter((p) => !excluded.has(p.id)).sort(byPath);
    const pages = selected
      .filter((p) => p.publishable)
      .map((p) => ({ id: p.id, path: p.path, change: p.status === 'new' ? 'new' : 'changed' }));
    return { preview: release.preview, live: release.live, pages, onlyLive: [], selected };
  }

  return { tree, list, search, changes };
}

/** The procedures this module answers, by their tRPC path. */
export const FIXTURE_PAGES_PROCEDURES = {
  'pages.tree': 'tree',
  'pages.list': 'list',
  'pages.search': 'search',
  'channels.changes': 'changes',
};
