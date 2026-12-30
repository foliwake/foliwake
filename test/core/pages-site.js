// A site with N lesson pages pushed into its `cli-push` source on the local store, through core (fast
// preview tests and bench/preview-pages-measure.js). `store` may name another endpoint (a latency proxy).
import '../isolate-ledger.js';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller } from '../../dist/core/index.js';
import { createWorkspace } from '../integration/helpers.js';
import { deleteTestBucket, localStoreConfig } from '../store/helpers.js';
import { asRole } from './helpers.js';

export const pageId = (i) => `p${String(i).padStart(3, '0')}`;

/** One lesson-like page: a heading, paragraphs, a list and links to its neighbours. */
export function lessonText(i, count, edit = 0) {
  const link = (j) => `/lessons/${pageId((j + count) % count)}`;
  const body = Array.from({ length: 12 }, (_, k) => `Paragraph ${k} of lesson ${i}, edit ${edit}. Drivers read this before the exam; it explains one rule in plain words.`).join('\n\n');
  return `---\nid: ${pageId(i)}\npath: /lessons/${pageId(i)}\ntitle: Lesson ${i}${edit ? ` (edit ${edit})` : ''}\n---\n\n# Lesson ${i}\n\n${body}\n\n## Rules\n\n- one\n- two\n- three\n\nNext: [lesson](${link(i + 1)}). Back: [lesson](${link(i - 1)}).\n`;
}

/** The pushed files of `count` pages; `edits` maps a page number to its edit counter. */
export const lessonFiles = (count, edits = {}) => Array.from({ length: count }, (_, i) => ({ path: `lessons/${pageId(i)}.md`, data: Buffer.from(lessonText(i, count, edits[i] ?? 0)).toString('base64') }));

/** `query`: a query.yaml committed with the site's code (query indexes). */
export async function pagesSite({ count, store = localStoreConfig(), site = 'lessons', query = null }) {
  const prefix = `foliwake-test-fp${randomBytes(3).toString('hex')}`;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-pages-site-'));
  // A folder (`file://…`) needs neither keys nor a store that runs.
  const isFolder = store.endpoint.startsWith('file:');
  const keys = { region: store.region, accessKeyEnv: 'FP_TEST_ACCESS_KEY', secretKeyEnv: 'FP_TEST_SECRET_KEY' };
  if (!isFolder) {
    process.env.FP_TEST_ACCESS_KEY = store.accessKeyId;
    process.env.FP_TEST_SECRET_KEY = store.secretAccessKey;
  }
  const configFile = path.join(dir, 'foliwake.config.json');
  const place = { endpoint: store.endpoint, bucket: `${prefix}-{site}`, createBucket: true };
  const provisioning = { sitesDir: 'sites', stateDir: 'state', storage: isFolder ? place : { ...place, ...keys } };
  await writeFile(configFile, `${JSON.stringify({ version: 1, addresses: { liveDomain: 'live.test', previewDomain: 'preview.test', scheme: 'http' }, sites: [], provisioning }, null, 2)}\n`);
  const workspace = await createWorkspace();
  let code;
  try {
    if (query) {
      await workspace.write('query.yaml', query);
      await workspace.commit('query indexes');
    }
    const bundle = path.join(dir, 'c.bundle');
    await promisify(execFile)('git', ['bundle', 'create', '--quiet', bundle, 'HEAD'], { cwd: workspace.cwd });
    code = { bundle: (await readFile(bundle)).toString('base64'), commit: await workspace.git('rev-parse', 'HEAD') };
  } finally {
    await workspace.remove();
  }
  const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
  const core = createCaller(runtime, { grant: asRole('acme', 'admin') });
  const wait = (op) => core.operations.wait({ site: op.site, id: op.id, until: 'commit', timeoutMs: 600_000 });
  const ok = (op, what) => {
    if (op.state !== 'succeeded') throw new Error(`${what}: ${op.state} ${JSON.stringify(op.error ?? op.result).slice(0, 800)}`);
    return op;
  };
  ok(await wait(await core.sites.create({ site, code, expect: { absent: true } })), 'create');
  const selected = async () => (await core.sources.list({ site })).sources[0].selected?.snapshot ?? null;
  /** A push of every page (`edits`: page number → edit counter), selected. */
  const push = async (edits = {}) => ok(await wait(await core.sources.push({ site, source: 'content', files: lessonFiles(count, edits), expect: { selected: await selected() } })), 'push');
  await push();
  return {
    site,
    dir,
    configFile,
    runtime,
    core,
    wait,
    ok,
    push,
    stateDir: path.join(dir, 'state', site),
    dbPath: path.join(dir, 'state', site, 'publisher.sqlite'),
    bucket: { ...store, bucket: `${prefix}-${site}` },
    preview: async () => (await core.sites.status({ site })).preview?.site_release ?? null,
    async close() {
      await closeCore(runtime);
      if (!isFolder) await deleteTestBucket({ ...store, bucket: `${prefix}-${site}` }).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    },
  };
}
