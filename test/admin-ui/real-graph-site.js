// A real site for the storage graph in the dashboard: five pages with images they share, published in three steps
// through core to a bucket of the local SeaweedFS, then a preview with changes nobody has published, and the real admin
// server on its configuration. `remove(key)`
// takes one stored object away, as a faulty clean-up would.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { AwsClient } from 'aws4fetch';
import sharp from 'sharp';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { startAdmin } from '../admin/helpers.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket, localStoreConfig } from '../store/helpers.js';

const SITE = 'g';

/** A picture of its own colours, so every name gives other bytes. */
async function picture(file, [r, g, b]) {
  const background = { r, g, b };
  const stripe = await sharp({ create: { width: 1600, height: 120, channels: 3, background: { r: b, g: r, b: g } } })
    .png()
    .toBuffer();
  const image = sharp({ create: { width: 1600, height: 900, channels: 3, background } });
  await image
    .composite([{ input: stripe, top: 300, left: 0 }])
    .jpeg()
    .toFile(file);
}

const pageText = ({ id, at, title, text, images }) =>
  [`---\nid: ${id}\npath: ${at}\ntitle: ${title}\n---\n\n# ${title}\n\n${text}\n`]
    .concat(images.map((name) => `\n![${name}](./images/${name}.jpg)\n`))
    .join('');

const PAGES = {
  home: { id: 'home', at: '/', title: 'Tidewater Museum', text: 'Open every day but Monday.', images: ['harbour'] },
  boats: {
    id: 'boats',
    at: '/collection/boats',
    title: 'Boats and models',
    text: 'Eleven boats.',
    images: ['harbour', 'sloop'],
  },
  charts: {
    id: 'charts',
    at: '/collection/charts',
    title: 'Sea charts',
    text: 'Charts from 1780 on.',
    images: ['harbour', 'chart'],
  },
  visit: {
    id: 'visit',
    at: '/visit',
    title: 'Plan your visit',
    text: 'Ten minutes from the station.',
    images: ['harbour'],
  },
  school: { id: 'school', at: '/visit/schools', title: 'School groups', text: 'Book two weeks ahead.', images: [] },
};

const LATER = { ...PAGES.charts, text: 'Charts from 1740 on, with a new room.' };

/** The last one takes the harbour picture from one of the four pages that share it. */
const EDITS = [
  { charts: LATER },
  {
    boats: { ...PAGES.boats, text: 'Twelve boats: the ferry is back.', images: ['harbour', 'ferry'] },
    charts: { ...LATER, images: ['chart'] },
  },
];

/** Changed in the preview, and in no live version. */
const WAITING = {
  boats: { ...EDITS[1].boats, text: 'Thirteen boats.' },
  charts: { ...EDITS[1].charts, text: 'Charts from 1700 on.' },
  visit: { ...PAGES.visit, text: 'Five minutes from the new station.' },
  school: { ...PAGES.school, text: 'Book a week ahead.' },
};

async function finished(core, accepted, until) {
  const operation = await core.operations.wait({ site: SITE, id: accepted.id, until, timeoutMs: 120_000 });
  assert.equal(operation.state, 'succeeded', JSON.stringify(operation.error));
  return operation;
}

async function previewAll(core) {
  const status = await core.sites.status({ site: SITE });
  const expect = { preview: status.preview?.site_release ?? null };
  const preview = await finished(core, await core.channels.preview({ site: SITE, pages: null, expect }), 'commit');
  return preview.result.siteRelease;
}

async function publishAll(core, pages) {
  const reviewed = { preview: await previewAll(core) };
  await finished(core, await core.channels.publish({ site: SITE, pages, expect: reviewed }), 'commit');
}

async function write(project, pages) {
  const content = path.join(project.root, `${SITE}-content`);
  for (const page of Object.values(pages)) await writeFile(path.join(content, `${page.id}.md`), pageText(page));
}

/** Runs `work` as the operator on the server: another person than the one in the browser. */
async function asOperator(project, work) {
  const { log } = console;
  console.log = () => {};
  const runtime = createCliRuntime({ configFile: project.file, contentFolder: null, debug: false });
  try {
    return await work(createOperatorCaller(runtime));
  } finally {
    await closeCore(runtime);
    console.log = log;
  }
}

function release(project) {
  return asOperator(project, async (core) => {
    const prepared = await core.code.prepare({ site: SITE });
    await core.operations.wait({ site: SITE, id: prepared.id, until: 'delivery', timeoutMs: 300_000 });
    await write(project, PAGES);
    await publishAll(core, Object.keys(PAGES));
    for (const edit of EDITS) {
      await write(project, edit);
      await publishAll(core, Object.keys(edit));
    }
    await write(project, WAITING);
    await previewAll(core);
  });
}

/** What another person does to the site meanwhile. */
function elsewhere(project) {
  const live = async (core) => (await core.sites.status({ site: SITE })).live.site_release;
  return {
    live: () => asOperator(project, live),
    /** Puts `pages` of the current preview live. */
    publish: (pages) =>
      asOperator(project, async (core) => {
        const { preview } = await core.sites.status({ site: SITE });
        const expect = { preview: preview.site_release };
        await finished(core, await core.channels.publish({ site: SITE, pages, expect }), 'commit');
      }),
    rollBack: (to) =>
      asOperator(project, async (core) => {
        const expect = { live: await live(core) };
        await finished(core, await core.channels.rollback({ site: SITE, to, expect }), 'commit');
      }),
    /** Another preview, with one more page beside the boats and the charts; its release. */
    previewWith: (id) =>
      asOperator(project, async (core) => {
        const page = { id, at: `/collection/${id}`, title: `The ${id}`, text: 'New in the hall.', images: [] };
        await write(project, { [id]: page });
        return previewAll(core);
      }),
  };
}

async function contentOf(project) {
  const { rm } = await import('node:fs/promises');
  const content = path.join(project.root, `${SITE}-content`);
  await rm(content, { recursive: true, force: true });
  await mkdir(path.join(content, 'images'), { recursive: true });
  const colours = { harbour: [40, 90, 120], sloop: [150, 80, 40], chart: [200, 190, 140], ferry: [70, 110, 60] };
  for (const [name, colour] of Object.entries(colours))
    await picture(path.join(content, 'images', `${name}.jpg`), colour);
}

/** The published site, its admin server, what another operator does, and how to take an object away. */
export async function realGraphSite() {
  const project = await makeProject({ ids: [SITE] });
  await contentOf(project);
  await release(project);
  const { bucket } = project.site(SITE).store;
  const config = { ...localStoreConfig(), bucket };
  const admin = await startAdmin(project.file, { env: { FOLIWAKE_SETTLE_DELAY_MS: '20' } });
  const client = new AwsClient({ ...config, service: 's3', retries: 0 });
  const remove = async (key) => {
    const signed = await client.sign(`${config.endpoint}/${bucket}/${key}`, { method: 'DELETE' });
    assert.ok((await fetch(signed)).status < 300, `delete ${key}`);
  };
  const close = async () => {
    await admin.stop();
    await deleteTestBucket(config);
    await project.cleanup();
  };
  return { site: SITE, admin, elsewhere: elsewhere(project), remove, close };
}
