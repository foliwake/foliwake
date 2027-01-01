// Isolated R1–R4 + rollback fixture for browsable website history (design
// note; task acceptance list). Built with the REAL publisher on any store
// (memory store in unit tests, a fresh foliwake-test-* bucket for the demo),
// on a controlled clock so every go-live time is known exactly:
//
//   init  2026-10-20T08:00Z  empty site, frontend X
//   R1    2026-10-21T09:00Z  pages / and /about; old title and image; frontend X
//   R2    2026-10-22T10:00Z  /about changed; / unchanged
//   R3    2026-10-23T16:05Z  code-only publication: frontend Y (styles + behaviour)
//   R4a   2026-10-23T18:05Z  / gets the new image
//   R4b   2026-10-23T19:00Z  /about removed (unpublish)
//   RB    2026-10-24T07:30Z  full rollback to R2 (content R2 + frontend X)
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { codeReleaseId } from '@foliwake/versioned-repository/foliwake-records';
import sharp from 'sharp';

import { REPO, commitCode, dbIn, editFile, git, makeWorkspace, open, readJson } from '../publish/helpers.js';

export const SITE = 'hist';
export const LIVE_HOST = 'hist.example.test';

export const TIMES = {
  init: '2026-10-20T08:00:00.000Z',
  R1: '2026-10-21T09:00:00.000Z',
  R2: '2026-10-22T10:00:00.000Z',
  R3: '2026-10-23T16:05:00.000Z',
  R4a: '2026-10-23T18:05:00.000Z',
  R4b: '2026-10-23T19:00:00.000Z',
  RB: '2026-10-24T07:30:00.000Z',
};

/** A clock that returns exactly what the fixture sets (each publish takes "no time"). */
function settableClock(iso) {
  let t = Date.parse(iso);
  return { now: () => new Date(t), set: (value) => (t = Date.parse(value)) };
}

export function homePage(title, image) {
  return `---
id: home
path: /
title: ${title}
---

# ${title}

Read [about us](/about), the [absolute about link](https://${LIVE_HOST}/about?from=home#team) and an [external page](https://example.org/elsewhere).

![${title} picture](./images/${image})
`;
}

export function aboutPage(text) {
  return `---
id: about
path: /about
title: About
---

# About

${text}

Back [home](https://${LIVE_HOST}/).
`;
}

const FRONTEND_MARK = (label) => `\n/* history fixture frontend ${label} */\nhtml[data-env] body { border-top: 6px solid ${label === 'X' ? 'rgb(10, 120, 10)' : 'rgb(200, 20, 20)'}; }\n`;
const SCRIPT_MARK = (label) => `\n// history fixture frontend ${label}\ndocument.documentElement.dataset.historyFrontend = ${JSON.stringify(label)};\n`;

async function setFrontend(ws, label) {
  const css = await readFile(path.join(REPO, 'styles/styles.css'), 'utf8');
  const js = await readFile(path.join(REPO, 'scripts/components.js'), 'utf8');
  await writeFile(path.join(ws, 'styles/styles.css'), css + FRONTEND_MARK(label));
  await writeFile(path.join(ws, 'scripts/components.js'), js + SCRIPT_MARK(label));
  return commitCode(ws, `frontend ${label}`);
}

function ok(result, what) {
  if (result.state !== 'committed' && result.state !== 'done') throw new Error(`${what} failed: ${JSON.stringify(result)}`);
  return result;
}

/**
 * Builds the fixture on `store`. Returns the workspace, publisher (open; close
 * it), the release IDs, the code releases and the image bytes.
 */
export async function buildHistoryFixture(store, { publisherOptions = {}, settings } = {}) {
  const ws = await makeWorkspace({ content: false });
  await mkdir(path.join(ws, 'content', 'images'), { recursive: true });
  const road = await readFile(path.join(REPO, 'content/images/road.jpg'));
  const oldImage = road;
  const newImage = await sharp(road).negate().jpeg().toBuffer(); // different pixels → different media
  await writeFile(path.join(ws, 'content/images/old.jpg'), oldImage);
  await writeFile(path.join(ws, 'content/images/new.jpg'), newImage);
  if (settings) {
    await writeFile(path.join(ws, 'site.yaml'), settings);
    git(ws, 'add', 'site.yaml');
  }
  await setFrontend(ws, 'X');
  const clock = settableClock(TIMES.init);
  const publisher = await open(ws, store, { site: SITE, now: clock.now, ...publisherOptions });
  const releases = {};
  releases.init = ok(await publisher.init({ requestedBy: 'fixture' }), 'init').siteRelease;
  const codeX = (await publisher.status()).live?.code_release ?? null;

  await writeFile(path.join(ws, 'content/home.md'), homePage('Home, first edition', 'old.jpg'));
  await writeFile(path.join(ws, 'content/about.md'), aboutPage('We started in 2020.'));
  clock.set(TIMES.R1);
  releases.R1 = ok(await publisher.publish({ pages: ['home', 'about'], requestedBy: 'alice' }), 'R1').siteRelease;

  await writeFile(path.join(ws, 'content/about.md'), aboutPage('We started in 2020 and moved in 2024.'));
  clock.set(TIMES.R2);
  releases.R2 = ok(await publisher.publish({ pages: ['about'], requestedBy: 'bob' }), 'R2').siteRelease;

  await setFrontend(ws, 'Y');
  clock.set(TIMES.R3);
  const prepared = ok(await publisher.prepareCode({ requestedBy: 'ci' }), 'prepare Y');
  const r3 = ok(await publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'ci' }), 'R3');
  releases.R3 = r3.siteRelease;

  await writeFile(path.join(ws, 'content/home.md'), homePage('Home, first edition', 'new.jpg'));
  clock.set(TIMES.R4a);
  releases.R4a = ok(await publisher.publish({ pages: ['home'], requestedBy: 'alice' }), 'R4a').siteRelease;
  await rm(path.join(ws, 'content/about.md'));
  clock.set(TIMES.R4b);
  releases.R4b = ok(await publisher.unpublish({ pages: ['about'], requestedBy: 'alice' }), 'R4b').siteRelease;

  clock.set(TIMES.RB);
  releases.RB = ok(await publisher.rollback({ to: releases.R2, requestedBy: 'owner' }), 'rollback').siteRelease;
  return { ws, publisher, clock, releases, codeX, codeY: prepared.codeRelease, dbPath: dbIn(ws), oldImage, newImage, editFile, copyFile };
}

/** Give a retained release a variant code record under its own ID, so the file checks still run. */
export async function codeVariant(memory, transforms, release, change) {
  const siteKey = `site-releases/${release}.json`;
  const sr = await readJson(memory, siteKey);
  const record = await readJson(memory, `code-releases/${sr.code_release}.json`);
  change(record);
  const id = codeReleaseId(record);
  const bytes = (data) => Buffer.from(JSON.stringify(data));
  await memory.putCreateOnly(`code-releases/${id}.json`, bytes(record));
  for (const file of Object.keys(record.files)) {
    const source = await memory.get(`code/${sr.code_release}/${file}`);
    if (source.status === 'ok') await memory.putCreateOnly(`code/${id}/${file}`, source.body);
  }
  transforms.set(siteKey, () => bytes({ ...sr, code_release: id }));
  return id;
}
