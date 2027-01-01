// Synthetic History for the dashboard's browser tests (and screenshots): eight versions of the fixture
// site `learn`, version 8 live, as the approved mockup has them; the plan of making version 3 live again
// (the header and the code differ from live, so every page changes) and a rollback that succeeds as
// version 9. Installed with Playwright routes on top of the fixture API, which has no engine.
const SITE = 'learn';
const sr = (n) => `sr_${String(n).padStart(32, '0')}`;

/** Today at hh:mm, `days` days back, as an ISO string. */
function at(days, hh, mm) {
  const date = new Date();
  date.setDate(date.getDate() - days);
  date.setHours(hh, mm, 0, 0);
  return date.toISOString();
}

const VERSIONS = [
  [8, at(0, 9, 52), 'content_publish', ['about', 'notes', 'nav'], null],
  [7, at(1, 17, 20), 'content_publish', ['changelog', 'guide', 'pricing'], null],
  [6, at(1, 11, 5), 'rollback_full', [], 4],
  [5, at(3, 16, 40), 'content_publish', ['install', 'publishing'], null],
  [4, at(3, 10, 12), 'site_migration', [], null],
  [3, at(4, 15, 30), 'content_publish', ['guide', 'install', 'notes', 'nav'], null],
  [2, at(5, 18, 2), 'content_publish', ['footer'], null],
  [1, at(5, 12, 0), 'init', [], null],
];

const CODE_OLD = 'cd_7e21b04c0ffee0000000000000000000';
const CODE_NEW = 'cd_a91f3c2c0ffee0000000000000000000';

function entry([n, liveFrom, event, pages, rollbackTo], liveUntil, current) {
  return {
    release: sr(n),
    site: SITE,
    contentRelease: `cr_${String(n).padStart(32, '0')}`,
    codeRelease: n >= 4 ? CODE_NEW : CODE_OLD,
    event,
    pages,
    rollbackTo: rollbackTo === null ? null : sr(rollbackTo),
    liveFrom,
    timeQuality: 'exact',
    liveUntil,
    requestedBy: 'alex@example.org',
    generation: n,
    current,
  };
}

/** The versions, newest first; with `madeLive` version 9 (version 3 made live again) is on top. */
export function historyEntries({ madeLive = false } = {}) {
  const list = madeLive ? [[9, new Date().toISOString(), 'rollback_full', [], 3], ...VERSIONS] : VERSIONS;
  return list.map((v, i) => entry(v, i === 0 ? null : list[i - 1][1], i === 0));
}

/** What making version 3 live again changes while version 8 (or `live`) is live. */
export function rollbackPlan(to = sr(3), live = sr(8)) {
  const page = (id, path, title, change, shared = null) => ({ id, path, title, change, livePath: path, shared });
  return {
    live,
    to,
    code: { changes: true, live: CODE_NEW, to: CODE_OLD },
    pages: [
      page('nav', '/nav', 'Header', 'changed', 'header'),
      page('guide', '/guide', 'Guide', 'changed'),
      page('notes', '/notes', 'Notes', 'changed'),
      { ...page('pricing', '/pricing', 'Pricing', 'returns'), livePath: null },
      page('about', '/about', 'About', 'removed'),
      page('changelog', '/changelog', 'Changelog', 'removed'),
    ],
    pagesNow: 8,
    pagesAfter: 8,
  };
}

const rpc = (data) => ({ json: { result: { data } } });

/**
 * Routes History of `learn` to the synthetic versions. Returns `state`: `calls` records the rollback
 * requests; after one, the history answers version 9 on top.
 */
export async function routeHistory(page) {
  const state = { madeLive: false, calls: [] };
  const allowed = { read: true, preview: true, 'publish.live': true, 'release.rollback': true };
  await page.route(new RegExp(`/api/sites/${SITE}/history\\?`), (route) => {
    const entries = historyEntries({ madeLive: state.madeLive });
    const body = { entries, next: null, head: entries[0].release, domain: 'history.example', browsable: true };
    return route.fulfill({ json: { ...body, problem: null, incomplete: null, availability: 'not_checked' } });
  });
  await page.route(/\/api\/rpc\/sites\.access\?/, (route) =>
    route.fulfill(rpc({ site: SITE, installation: false, role: 'admin', live: true, actions: allowed })),
  );
  await page.route(/\/api\/rpc\/channels\.rollbackChanges\?/, (route) => {
    const input = JSON.parse(new URL(route.request().url()).searchParams.get('input') ?? '{}');
    return route.fulfill(rpc(rollbackPlan(input.to, state.madeLive ? sr(9) : sr(8))));
  });
  const operation = (stateName) => ({
    id: 'op_fixture_rollback',
    kind: 'rollback',
    site: SITE,
    state: stateName,
    cancellable: false,
    cancelRequested: false,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    result: {
      state: 'committed',
      code: null,
      message: null,
      siteRelease: sr(9),
      generation: 9,
      previousSiteRelease: sr(8),
    },
    delivery: { state: 'done' },
  });
  await page.route(/\/api\/rpc\/channels\.rollback$/, (route) => {
    state.calls.push(JSON.parse(route.request().postData() ?? 'null'));
    state.madeLive = true;
    return route.fulfill(rpc(operation('succeeded')));
  });
  return state;
}

export const RELEASE = sr;
