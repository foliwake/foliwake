// Synthetic Sources states for the dashboard's browser tests (and screenshots), on top of the fixture API:
// `learn` with its Markdown folder, a Git repository and Google Docs; the Git source updated, held up by a
// rate limit, or failed at a page without a title (with the failed update and its file). And an Activity
// with a fixed preview failure.
const SITE = 'learn';

/** Today at hh:mm as an ISO string. */
function today(hh, mm) {
  const date = new Date();
  date.setHours(hh, mm, 0, 0);
  return date.toISOString();
}

const synced = (at) => ({ snapshot: 'sn_1', sequence: 3, revision: '3f9a1c2', at, items: 7, errors: 0 });

function gitSync(state) {
  if (state === 'attention') {
    const reason = 'SOURCE_RATE_LIMITED: GitHub is limiting requests from this server.';
    return { failed: true, at: today(9, 45), reason, code: 'SOURCE_RATE_LIMITED', selected: synced(today(9, 30)) };
  }
  if (state === 'failed') {
    const reason = 'SOURCE_INVALID: content/notes.md has no title in its front matter.';
    return { failed: true, at: today(9, 58), reason, code: 'SOURCE_INVALID', selected: synced(today(9, 45)) };
  }
  return synced(today(9, 45));
}

/** The failed update of `failed`: its problem names the file and the fix. */
export function failedUpdate() {
  const problem = {
    severity: 'error',
    code: 'PAGE_NO_TITLE',
    source: 'help',
    file: 'content/notes.md',
    line: 1,
    page: null,
    url: 'https://github.com/foliwake/foliwake-demo-content/blob/main/content/notes.md',
    message: 'The update stopped at a page with no title: content/notes.md has no title: in its front matter.',
    hint: 'Add title: Notes there, then update again.',
    details: null,
    facts: {},
  };
  const at = today(9, 58);
  return {
    id: 'job_fixture_sync_failed',
    site: SITE,
    kind: 'sync',
    sources: ['help'],
    pages: null,
    state: 'failed',
    stage: null,
    cancellable: false,
    startedAt: at,
    finishedAt: at,
    code: 'SOURCE_INVALID',
    message: problem.message,
    problems: [problem],
    steps: [],
    result: null,
  };
}

/** Routes `learn` to the state: `normal`, `attention` (rate limit) or `failed` (a page without a title). */
export async function routeSources(page, state = 'normal') {
  await page.route(`**/api/sites/${SITE}`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const source of body.sources) {
      if (source.id === 'lessons') Object.assign(source, { displayName: 'Project folder' });
      if (source.id === 'help') {
        Object.assign(source, { plugin: 'git-markdown', displayName: 'foliwake-demo-content' });
        source.states = { ...source.states, plugin: 'installed', sync: gitSync(state) };
      }
      if (source.id === 'docs') source.states = { ...source.states, sync: synced(today(8, 12)) };
    }
    await route.fulfill({ response, json: body });
  });
  if (state !== 'failed') return;
  await page.route(`**/api/sites/${SITE}/operations`, (route) =>
    route.fulfill({ json: { operations: [failedUpdate()] } }),
  );
}

/** History › Activity: a publication, a preview, a source update, and a preview failure fixed later. */
export async function routeActivity(page) {
  const op = (id, kind, at, over = {}) => ({
    id,
    kind,
    site: SITE,
    state: 'succeeded',
    cancellable: false,
    cancelRequested: false,
    startedAt: at,
    finishedAt: at,
    ...over,
  });
  const committed = (generation) => ({
    state: 'committed',
    code: null,
    message: null,
    siteRelease: `sr_${String(generation).padStart(32, '0')}`,
    generation,
    previousSiteRelease: null,
  });
  const yesterday = (hh, mm) => new Date(Date.parse(today(hh, mm)) - 86_400_000).toISOString();
  const error = { code: 'PREVIEW_FAILED', message: 'PREVIEW_FAILED: a page has no title (content/notes.md).' };
  const operations = [
    op('op_publish_8', 'publish', today(9, 52), { result: committed(8) }),
    op('op_preview_2', 'preview', today(9, 48)),
    op('op_sync_1', 'sync', today(9, 45)),
    op('op_preview_1', 'preview', today(9, 31), { state: 'failed', error }),
    op('op_publish_7', 'publish', yesterday(17, 20), { result: committed(7) }),
    op('op_rollback_6', 'rollback', yesterday(11, 5), { result: committed(6) }),
    op('op_deploy', 'code.deploy', yesterday(10, 12)),
  ];
  await page.route(/\/api\/rpc\/operations\.list\?/, (route) =>
    route.fulfill({ json: { result: { data: { site: SITE, operations } } } }),
  );
}
