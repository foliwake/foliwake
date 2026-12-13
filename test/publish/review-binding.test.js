// `publish --expect` publishes exactly the content and code pair the reviewer looked at.
// A bare preview release names the plain preview host's pair. A branch host hands out a target
// that also names its code (X-Publish-Expect), so it cannot be mistaken for the plain host's.
// Through the actual preview HTTP handler, the real publisher and branch manager, on the memory store.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { parseExpectedVersion } from '@foliwake/release-formats/branches';
import { startOrigin } from '@foliwake/origin/server';
import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { entryDigest } from '../../dist/publish/records.js';
import { canonicalBytes } from '../../dist/shared/canonical.js';
import { cleanupAll, commitCode, dbIn, editFile, helpPage, live, open, questionsPage, readJson, setup, writeContent } from './helpers.js';

const servers = [];
after(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  await cleanupAll();
});

async function listenPreview(store) {
  const server = await startOrigin({ store, site: 'test', port: 0, channel: 'preview', defaultBranch: 'main', log() {} });
  servers.push(server);
  return server.address().port;
}

// node:http, because fetch() does not let us set Host.
function request(port, pathname, host, { method = 'GET', headers: extraHeaders = {} } = {}) {
  return new Promise((resolve, reject) => {
    const headers = host ? { host, ...extraHeaders } : extraHeaders;
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

function branchHost(port, branch) {
  return `${branchLabel(branch)}.localhost:${port}`;
}

async function prepareOtherCode(ws, publisher, label) {
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* ${label} */\n`);
  const sha = commitCode(ws, label);
  const prepared = await publisher.prepareCode({});
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  return { codeRelease: prepared.codeRelease, sha };
}

// Live on code A with `questions` published; code B prepared; `questions` edited, not previewed.
async function siteWithTwoCodes(options) {
  const site = await setup(options);
  const first = await site.publisher.publish({ pages: ['home', 'questions'] });
  assert.equal(first.state, 'committed', JSON.stringify(first));
  const codeA = (await live(site.store)).sr.code_release;
  const b = await prepareOtherCode(site.ws, site.publisher, 'code B');
  await writeContent(site.ws, 'questions.md', questionsPage('Reviewed answer.'));
  const branches = await createBranchManager({ store: site.store, dbPath: dbIn(site.ws), defaultBranch: 'main' });
  const selectBranch = async (branch, code, sha) => {
    const selected = await branches.select({ branch, codeRelease: code, sourceRevision: `git:${sha}`, requestedBy: 'test' });
    assert.equal(selected.state, 'done', JSON.stringify(selected));
  };
  const close = () => {
    site.publisher.close();
    branches.close();
  };
  return { ...site, branches, selectBranch, close, codeA, codeB: b.codeRelease, shaB: b.sha };
}

async function previewed(publisher, pages, compilationCode) {
  const result = await publisher.preview({ pages, requestedBy: 'test', ...(compilationCode ? { compilationCode } : {}) });
  assert.equal(result.state, 'done', JSON.stringify(result));
  return result.siteRelease;
}

function previewSiteRelease(store, id) {
  return readJson(store, `preview/site-releases/${id}.json`);
}

async function liveRefBytes(store) {
  const stored = await store.get('refs/live.json');
  return stored.body.toString('utf8');
}

async function assertRefused(store, attempt, { code, names }) {
  const before = await liveRefBytes(store);
  const result = await attempt();
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.code, code, JSON.stringify(result));
  for (const name of names) assert.ok(result.message.includes(name), result.message);
  assert.match(result.message, /Nothing was published/);
  assert.equal(await liveRefBytes(store), before, 'refs/live.json is not written');
}

describe('gap A: a preview prepared for other code (preview --code)', () => {
  test('a page with no template and no site blocks is refused under live code, naming both codes', async () => {
    const { store, publisher, close, codeA, codeB } = await siteWithTwoCodes();
    try {
      const reviewed = await previewed(publisher, ['questions'], codeB);
      assert.equal((await previewSiteRelease(store, reviewed)).code_release, codeA);
      await assertRefused(store, () => publisher.publish({ pages: ['questions'], expect: { preview: reviewed } }), {
        code: 'PUBLISH_PREVIEW_CHANGED',
        names: [reviewed, codeA, codeB, '--code'],
      });
    } finally {
      close();
    }
  });

  test('the review record survives another state database: the refusal needs no local intent', async () => {
    const { ws, store, publisher, close, codeA, codeB } = await siteWithTwoCodes();
    const other = await open(ws, store, { dbPath: path.join(ws, '.foliwake', 'other.sqlite') });
    try {
      const reviewed = await previewed(publisher, ['questions'], codeB);
      assert.equal((await previewSiteRelease(store, reviewed)).prepared_for_code, codeB);
      await assertRefused(store, () => other.publish({ pages: ['questions'], expect: { preview: reviewed } }), {
        code: 'PUBLISH_PREVIEW_CHANGED',
        names: [codeA, codeB],
      });
    } finally {
      other.close();
      close();
    }
  });

  test('entry bytes, digests and the plain host ETag do not change with --code', async () => {
    const { store, publisher, close, codeB } = await siteWithTwoCodes();
    const port = await listenPreview(store);
    try {
      const plainRelease = await previewed(publisher, ['questions']);
      const plainPage = await request(port, '/questions');
      const plainEntries = (await readJson(store, `preview/content-releases/${(await previewSiteRelease(store, plainRelease)).content_release}.json`)).entries;

      const codeRelease = await previewed(publisher, ['questions'], codeB);
      const codePage = await request(port, '/questions');
      const codeEntries = (await readJson(store, `preview/content-releases/${(await previewSiteRelease(store, codeRelease)).content_release}.json`)).entries;

      assert.deepEqual(codeEntries['/questions'], plainEntries['/questions']);
      assert.equal(entryDigest(codeEntries['/questions'], 1), entryDigest(plainEntries['/questions'], 1));
      assert.equal(codePage.headers.etag, plainPage.headers.etag);
      assert.equal(codePage.text, plainPage.text);
    } finally {
      close();
    }
  });

  test('--code naming the live code changes nothing: no field, and it publishes', async () => {
    const { store, publisher, close, codeA } = await siteWithTwoCodes();
    try {
      const reviewed = await previewed(publisher, ['questions'], codeA);
      assert.equal(Object.hasOwn(await previewSiteRelease(store, reviewed), 'prepared_for_code'), false);
      const published = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed } });
      assert.equal(published.state, 'committed', JSON.stringify(published));
    } finally {
      close();
    }
  });

  test('the field describes one release: a later preview without --code binds the plain pair again', async () => {
    const { ws, store, publisher, close, codeA, codeB } = await siteWithTwoCodes();
    try {
      await previewed(publisher, ['questions'], codeB);
      await writeContent(ws, 'help.md', helpPage('Help.'));
      const reviewed = await previewed(publisher, ['help']);
      assert.equal(Object.hasOwn(await previewSiteRelease(store, reviewed), 'prepared_for_code'), false);
      const published = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed } });
      assert.equal(published.state, 'committed', JSON.stringify(published));
      assert.equal((await live(store)).sr.code_release, codeA);
    } finally {
      close();
    }
  });

  test('a later preview with --code marks the release, kept pages included', async () => {
    const { ws, store, publisher, close, codeB } = await siteWithTwoCodes();
    try {
      await previewed(publisher, ['questions']);
      await writeContent(ws, 'help.md', helpPage('Help.'));
      const reviewed = await previewed(publisher, ['help'], codeB);
      await assertRefused(store, () => publisher.publish({ pages: ['questions'], expect: { preview: reviewed } }), {
        code: 'PUBLISH_PREVIEW_CHANGED',
        names: [codeB],
      });
    } finally {
      close();
    }
  });

  test('a preview that lost its CAS and rebased keeps the field', async () => {
    let interleave = null;
    const { ws, store, publisher, close, codeB } = await siteWithTwoCodes({
      hooks: {
        beforeCas: async () => {
          const run = interleave;
          interleave = null;
          if (run) await run();
        },
      },
    });
    const other = await open(ws, store, { dbPath: path.join(ws, '.foliwake', 'other.sqlite') });
    try {
      await previewed(publisher, ['questions']);
      await writeContent(ws, 'help.md', helpPage('Help.'));
      let rebasedOnto = null;
      interleave = async () => {
        rebasedOnto = await previewed(other, ['help']);
      };
      const reviewed = await previewed(publisher, ['questions'], codeB);
      const record = await previewSiteRelease(store, reviewed);
      assert.equal(record.parent, rebasedOnto, 'the preview did rebase');
      assert.equal(record.prepared_for_code, codeB);
    } finally {
      other.close();
      close();
    }
  });

  test('promoting the code it was prepared for does not replace the review', async () => {
    const { store, publisher, close, codeA, codeB } = await siteWithTwoCodes();
    try {
      const reviewed = await previewed(publisher, ['questions'], codeB);
      assert.equal((await publisher.promoteCode({ codeRelease: codeB, requestedBy: 'test' })).state, 'committed');
      await assertRefused(store, () => publisher.publish({ pages: ['questions'], expect: { preview: reviewed } }), {
        code: 'PUBLISH_CODE_CHANGED',
        names: [codeA, codeB],
      });
      const again = await previewed(publisher, ['questions']);
      assert.equal(Object.hasOwn(await previewSiteRelease(store, again), 'prepared_for_code'), false);
      const published = await publisher.publish({ pages: ['questions'], expect: { preview: again } });
      assert.equal(published.state, 'committed', JSON.stringify(published));
      assert.equal((await live(store)).sr.code_release, codeB);
    } finally {
      close();
    }
  });
});

describe('gap B: a page viewed on a branch host', () => {
  test('the branch host names its code, not the bare preview release; that target is refused under other live code', async () => {
    const { store, publisher, selectBranch, close, codeA, codeB, shaB } = await siteWithTwoCodes();
    const port = await listenPreview(store);
    try {
      const reviewed = await previewed(publisher, ['questions']);
      await selectBranch('feature/b', codeB, shaB);
      const page = await request(port, '/questions', branchHost(port, 'feature/b'));
      assert.equal(page.status, 200, page.text);
      assert.equal(page.headers['x-code-release'], codeB);
      assert.equal(page.headers['x-preview-release'], undefined, 'no bare identity to copy');
      assert.equal(page.headers['x-publish-expect'], `${reviewed}@${codeB}`);

      const expect = parseExpectedVersion(page.headers['x-publish-expect']);
      assert.deepEqual(expect, { preview: reviewed, code: codeB });
      await assertRefused(store, () => publisher.publish({ pages: ['questions'], expect }), {
        code: 'PUBLISH_PREVIEW_CHANGED',
        names: [reviewed, codeA, codeB, 'branch host'],
      });
    } finally {
      close();
    }
  });

  test('a branch host selecting the live code gives a target that publishes that pair', async () => {
    const { ws, store, publisher, selectBranch, close, codeA } = await siteWithTwoCodes();
    const port = await listenPreview(store);
    try {
      const reviewed = await previewed(publisher, ['questions']);
      const sha = commitCode(ws, 'unrelated');
      await selectBranch('feature/a', codeA, sha);
      const page = await request(port, '/questions', branchHost(port, 'feature/a'));
      assert.equal(page.headers['x-publish-expect'], `${reviewed}@${codeA}`);
      const expect = parseExpectedVersion(page.headers['x-publish-expect']);
      const published = await publisher.publish({ pages: ['questions'], expect });
      assert.equal(published.state, 'committed', JSON.stringify(published));
      assert.equal((await live(store)).sr.code_release, codeA);
    } finally {
      close();
    }
  });

  test('promoting the branch code does not replace the review: the target is still refused', async () => {
    const { store, publisher, close, codeA, codeB } = await siteWithTwoCodes();
    try {
      const reviewed = await previewed(publisher, ['questions']);
      assert.equal((await publisher.promoteCode({ codeRelease: codeB, requestedBy: 'test' })).state, 'committed');
      await assertRefused(store, () => publisher.publish({ pages: ['questions'], expect: { preview: reviewed, code: codeB } }), {
        code: 'PUBLISH_CODE_CHANGED',
        names: [codeA, codeB],
      });
    } finally {
      close();
    }
  });

  test('a retry after live moved to other code refuses the target and writes no page to live', async () => {
    let interleave = null;
    const { ws, store, publisher, close, codeA, codeB } = await siteWithTwoCodes({
      hooks: {
        beforeCas: async () => {
          const run = interleave;
          interleave = null;
          if (run) await run();
        },
      },
    });
    const other = await open(ws, store, { dbPath: path.join(ws, '.foliwake', 'other.sqlite') });
    try {
      assert.equal((await other.prepareCode({})).codeRelease, codeB);
      const reviewed = await previewed(publisher, ['questions']);
      let promoted;
      interleave = async () => {
        promoted = await other.promoteCode({ codeRelease: codeB, requestedBy: 'test' });
      };
      const result = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed, code: codeA } });
      assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
      assert.equal(result.state, 'failed', JSON.stringify(result));
      assert.equal(result.code, 'PUBLISH_CODE_CHANGED');
      const after = await live(store);
      assert.equal(after.sr.code_release, codeB);
      assert.doesNotMatch(await pageBodyOf(store, after, '/questions'), /Reviewed answer/);
    } finally {
      other.close();
      close();
    }
  });

  test('a malformed code in expect is a bad request', async () => {
    const { publisher, close } = await siteWithTwoCodes();
    try {
      const reviewed = await previewed(publisher, ['questions']);
      const result = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed, code: 'nonsense' } });
      assert.equal(result.code, 'PUBLISH_BAD_REQUEST', JSON.stringify(result));
    } finally {
      close();
    }
  });

  test('parseExpectedVersion reads both forms and nothing else', () => {
    const release = `sr_${'1'.repeat(32)}`;
    const code = `cd_${'2'.repeat(64)}`;
    assert.deepEqual(parseExpectedVersion(release), { preview: release });
    assert.deepEqual(parseExpectedVersion(`${release}@${code}`), { preview: release, code });
    for (const bad of ['', release.slice(1), `${release}@`, `${release}@sr_${'1'.repeat(32)}`, `${release}@${code}@${code}`, code]) {
      assert.equal(parseExpectedVersion(bad), null, bad);
    }
  });
});

async function pageBodyOf(store, { cr }, pagePath) {
  const digest = cr.entries[pagePath].body.slice('sha256:'.length);
  const stored = await store.get(`blobs/sha256/${digest}.html`);
  return stored.status === 'ok' ? stored.body.toString('utf8') : '';
}

describe('body, Markdown and index responses of a branch host', () => {
  // `questions` previewed and reviewed; branch feature/b selects code B.
  async function branchHostSite() {
    const site = await siteWithTwoCodes();
    const port = await listenPreview(site.store);
    const reviewed = await previewed(site.publisher, ['questions']);
    await site.selectBranch('feature/b', site.codeB, site.shaB);
    return { ...site, port, reviewed, host: branchHost(port, 'feature/b') };
  }

  function assertNoBareRelease(response, status, what) {
    assert.equal(response.status, status, `${what}: ${response.text}`);
    assert.equal(response.headers['x-preview-release'], undefined, `${what} names no bare release`);
  }

  test('.plain.html: 200, HEAD, 304 and 404 name no bare release; the branch is still named', async () => {
    const { port, host, close } = await branchHostSite();
    try {
      const page = await request(port, '/questions.plain.html', host);
      assertNoBareRelease(page, 200, 'GET');
      assert.equal(page.headers['x-preview-branch'], 'feature/b');
      assert.match(page.text, /Reviewed answer/);
      assertNoBareRelease(await request(port, '/questions.plain.html', host, { method: 'HEAD' }), 200, 'HEAD');
      const headers = { 'if-none-match': page.headers.etag };
      assertNoBareRelease(await request(port, '/questions.plain.html', host, { headers }), 304, 'conditional GET');
      assertNoBareRelease(await request(port, '/nope.plain.html', host), 404, 'missing page');
    } finally {
      close();
    }
  });

  test('.md: 200, HEAD, 304 and 404 name no bare release; the branch is still named', async () => {
    const { port, host, close } = await branchHostSite();
    try {
      const page = await request(port, '/questions.md', host);
      assertNoBareRelease(page, 200, 'GET');
      assert.equal(page.headers['x-preview-branch'], 'feature/b');
      assert.match(page.text, /Reviewed answer/);
      assertNoBareRelease(await request(port, '/questions.md', host, { method: 'HEAD' }), 200, 'HEAD');
      const headers = { 'if-none-match': page.headers.etag };
      assertNoBareRelease(await request(port, '/questions.md', host, { headers }), 304, 'conditional GET');
      assertNoBareRelease(await request(port, '/nope.md', host), 404, 'missing page');
    } finally {
      close();
    }
  });

  test('query indexes and the sitemap: refused, naming no bare release', async () => {
    const { port, host, close } = await branchHostSite();
    try {
      const index = await request(port, '/query-index.json', host);
      assertNoBareRelease(index, 404, 'index');
      assert.equal(index.headers['x-index-unavailable'], 'branch-host');
      const sitemap = await request(port, '/sitemap.xml', host);
      assertNoBareRelease(sitemap, 404, 'sitemap');
      assert.equal(sitemap.headers['x-index-unavailable'], 'branch-host');
    } finally {
      close();
    }
  });

  test('the same URLs on the plain preview host keep X-Preview-Release, and it publishes', async () => {
    const { store, publisher, port, reviewed, close, codeA } = await branchHostSite();
    try {
      const plainBody = await request(port, '/questions.plain.html');
      assert.equal(plainBody.status, 200, plainBody.text);
      assert.equal(plainBody.headers['x-preview-release'], reviewed);
      const markdown = await request(port, '/questions.md');
      assert.equal(markdown.status, 200, markdown.text);
      assert.equal(markdown.headers['x-preview-release'], reviewed);
      const expect = parseExpectedVersion(plainBody.headers['x-preview-release']);
      const published = await publisher.publish({ pages: ['questions'], expect });
      assert.equal(published.state, 'committed', JSON.stringify(published));
      assert.equal((await live(store)).sr.code_release, codeA);
    } finally {
      close();
    }
  });
});

describe('the normal flow from the plain preview host', () => {
  test('X-Preview-Release publishes the pair; the release record has no new field', async () => {
    const { store, publisher, selectBranch, close, codeA, codeB, shaB } = await siteWithTwoCodes();
    const port = await listenPreview(store);
    try {
      const reviewed = await previewed(publisher, ['questions']);
      await selectBranch('feature/b', codeB, shaB);
      const page = await request(port, '/questions');
      assert.equal(page.headers['x-preview-release'], reviewed);
      assert.equal(page.headers['x-code-release'], codeA);
      assert.equal(page.headers['x-publish-expect'], undefined);

      const record = await previewSiteRelease(store, reviewed);
      assert.deepEqual(Object.keys(record).sort(), [
        'code_release', 'content_release', 'created_at', 'eligibility', 'html_contract', 'live_site_release',
        'operation', 'parent', 'preview_update', 'retained_from', 'schema', 'site',
      ].filter((key) => Object.hasOwn(record, key)));
      assert.equal(Object.hasOwn(record, 'prepared_for_code'), false);

      const published = await publisher.publish({ pages: ['questions'], expect: parseExpectedVersion(page.headers['x-preview-release']) });
      assert.equal(published.state, 'committed', JSON.stringify(published));
      assert.equal((await live(store)).sr.code_release, codeA);
    } finally {
      close();
    }
  });
});

describe('recovering a CAS whose outcome is unknown', () => {
  class Crash extends Error {}

  const liveCasCount = (store, from) => store.log.slice(from).filter(([op, key]) => op === 'putIfMatch' && key === 'refs/live.json').length;

  // A site whose next live CAS can run one interleaved step on either side of it.
  async function siteWithInterleave() {
    let beforeCas = null;
    let afterCas = null;
    const hooks = {
      beforeCas: async () => {
        const run = beforeCas;
        beforeCas = null;
        if (run) await run();
      },
      afterCas: async () => {
        const run = afterCas;
        afterCas = null;
        if (run) await run();
      },
    };
    const site = await siteWithTwoCodes({ hooks });
    const other = await open(site.ws, site.store, { dbPath: path.join(site.ws, '.foliwake', 'other.sqlite') });
    const advancePreview = async () => {
      await writeContent(site.ws, 'help.md', helpPage('A later draft.'));
      await previewed(other, ['help']);
    };
    const armBeforeCas = (run) => {
      beforeCas = run;
    };
    const armAfterCas = (run) => {
      afterCas = run;
    };
    const closeBoth = () => {
      other.close();
      site.close();
    };
    return { ...site, other, advancePreview, armBeforeCas, armAfterCas, closeBoth };
  }

  test('not committed so far, preview advanced: fenced, refused, not resent, the same release live', async () => {
    const { store, publisher, advancePreview, armBeforeCas, closeBoth } = await siteWithInterleave();
    try {
      const reviewed = await previewed(publisher, ['questions']);
      armBeforeCas(async () => {
        await advancePreview();
        store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous' });
      });
      const before = (await live(store)).ref;
      const mark = store.log.length;
      const result = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed } });
      assert.equal(result.state, 'failed', JSON.stringify(result));
      assert.equal(result.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(result));
      assert.ok(result.message.includes(reviewed), result.message);
      assert.equal(liveCasCount(store, mark), 2, 'the first CAS and the fence; the stale CAS is not resent');
      assert.deepEqual((await live(store)).ref, { ...before, fenced_by: result.operationId });
    } finally {
      closeBoth();
    }
  });

  test('recover() after a crash before the CAS, preview advanced: fenced, refused, the same release live', async () => {
    const { store, publisher, advancePreview, armBeforeCas, closeBoth } = await siteWithInterleave();
    try {
      const reviewed = await previewed(publisher, ['questions']);
      armBeforeCas(async () => {
        throw new Crash('crash before the CAS');
      });
      await assert.rejects(publisher.publish({ pages: ['questions'], expect: { preview: reviewed } }), Crash);
      await advancePreview();
      const before = (await live(store)).ref;
      const mark = store.log.length;
      const report = await publisher.recover();
      const [operation] = report.operations;
      assert.equal(operation.state, 'failed', JSON.stringify(operation));
      assert.equal(operation.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(operation));
      assert.equal(liveCasCount(store, mark), 1, 'the fence: a crash cannot prove the CAS was never sent');
      assert.deepEqual((await live(store)).ref, { ...before, fenced_by: operation.operationId });
    } finally {
      closeBoth();
    }
  });

  test('proven not committed, preview still the reviewed one: the identical CAS is resent and publishes', async () => {
    const { store, publisher, armBeforeCas, closeBoth } = await siteWithInterleave();
    try {
      const reviewed = await previewed(publisher, ['questions']);
      armBeforeCas(async () => {
        store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous' });
      });
      const mark = store.log.length;
      const result = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed } });
      assert.equal(result.state, 'committed', JSON.stringify(result));
      assert.equal(liveCasCount(store, mark), 2);
    } finally {
      closeBoth();
    }
  });

  test('the review cannot be read: stays commit_unknown without a resend; recover() finishes it', async () => {
    const { store, publisher, armBeforeCas, closeBoth } = await siteWithInterleave();
    try {
      const reviewed = await previewed(publisher, ['questions']);
      armBeforeCas(async () => {
        store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous' });
        store.injectFault({ op: 'get', key: 'refs/preview.json', when: 'before', kind: 'unavailable' });
      });
      const mark = store.log.length;
      const result = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed } });
      assert.equal(result.state, 'commit_unknown', JSON.stringify(result));
      assert.equal(result.code, 'PUBLISH_COMMIT_UNKNOWN');
      assert.equal(liveCasCount(store, mark), 1, 'nothing is resent on an unread review');
      const report = await publisher.recover();
      assert.equal(report.operations[0].state, 'committed', JSON.stringify(report.operations[0]));
    } finally {
      closeBoth();
    }
  });

  test('the CAS applied and its response was lost, preview advanced: reconciled as committed', async () => {
    const { store, publisher, advancePreview, armBeforeCas, closeBoth } = await siteWithInterleave();
    try {
      const reviewed = await previewed(publisher, ['questions']);
      armBeforeCas(async () => {
        await advancePreview();
        store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'after', kind: 'ambiguous' });
      });
      const mark = store.log.length;
      const result = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed } });
      assert.equal(result.state, 'committed', JSON.stringify(result));
      assert.equal(liveCasCount(store, mark), 1, 'exactly one CAS');
      assert.equal((await live(store)).ref.operation, result.operationId);
    } finally {
      closeBoth();
    }
  });

  test('the CAS applied, live moved on and preview advanced: recover() reconciles it as committed, superseded', async () => {
    const { store, publisher, other, advancePreview, armAfterCas, closeBoth } = await siteWithInterleave();
    try {
      const reviewed = await previewed(publisher, ['questions']);
      armAfterCas(async () => {
        throw new Crash('crash after the CAS');
      });
      await assert.rejects(publisher.publish({ pages: ['questions'], expect: { preview: reviewed } }), Crash);
      const applied = (await live(store)).ref;
      await advancePreview();
      const later = await other.publish({ pages: ['help'] });
      assert.equal(later.state, 'committed', JSON.stringify(later));
      const mark = store.log.length;
      const report = await publisher.recover();
      const operation = report.operations.find((item) => item.operationId === applied.operation);
      assert.equal(operation.state, 'committed', JSON.stringify(report.operations));
      assert.match(operation.message, /superseded/);
      assert.equal(liveCasCount(store, mark), 0);
    } finally {
      closeBoth();
    }
  });
});

describe('old preview records (no prepared_for_code)', () => {
  // A release written before the field: the same record with the field removed, under a new ID.
  async function withoutField(store, reviewed) {
    const { prepared_for_code: removed, ...oldRecord } = await previewSiteRelease(store, reviewed);
    assert.ok(removed);
    const oldId = `sr_${'a'.repeat(32)}`;
    await store.putCreateOnly(`preview/site-releases/${oldId}.json`, canonicalBytes({ ...oldRecord, parent: reviewed }), 'application/json');
    const ref = await store.get('refs/preview.json');
    const parsed = JSON.parse(ref.body.toString('utf8'));
    const next = { ...parsed, generation: parsed.generation + 1, site_release: oldId };
    await store.putIfMatch('refs/preview.json', canonicalBytes(next), ref.token, 'application/json');
    return oldId;
  }

  test('read as the plain host pair: publishes under the code recorded in it', async () => {
    const { store, publisher, close, codeA, codeB } = await siteWithTwoCodes();
    try {
      const oldId = await withoutField(store, await previewed(publisher, ['questions'], codeB));
      const published = await publisher.publish({ pages: ['questions'], expect: { preview: oldId } });
      assert.equal(published.state, 'committed', JSON.stringify(published));
      assert.equal((await live(store)).sr.code_release, codeA);
    } finally {
      close();
    }
  });

  test('still refused when live code moved since', async () => {
    const { store, publisher, close, codeA, codeB } = await siteWithTwoCodes();
    try {
      const oldId = await withoutField(store, await previewed(publisher, ['questions'], codeB));
      assert.equal((await publisher.promoteCode({ codeRelease: codeB, requestedBy: 'test' })).state, 'committed');
      await assertRefused(store, () => publisher.publish({ pages: ['questions'], expect: { preview: oldId } }), {
        code: 'PUBLISH_CODE_CHANGED',
        names: [codeA, codeB],
      });
    } finally {
      close();
    }
  });
});
