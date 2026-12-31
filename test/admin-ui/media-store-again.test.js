// The file of an item that is no picture, stored again after the storage lost it, in Chrome against a real `foliwake
// admin` and a real site on a local folder: only the very same bytes are sent, in parts with their progress, and the
// item stays as it is.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { openStore } from '../../dist/store/index.js';
import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { mediaSites, placed } from '../core/media-site.js';
import { mp3Bytes } from '../files/upload-helpers.js';
import { launchBrowser } from '../helpers/browser.js';

const MiB = 1024 * 1024;
const SHOTS = process.env.FOLIWAKE_SHOTS;

describe('Media, a file stored again', { timeout: 120_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  let folder;
  let config;
  const talk = randomBytes(20 * MiB);
  const greeting = mp3Bytes(4000);
  const files = {};
  const problems = [];
  const sent = [];

  const dialog = () => page.getByTestId('media-store-again');
  const drawer = () => page.getByTestId('media-drawer');
  const button = (within, name) => within.getByRole('button', { name, exact: true });
  const choose = (file) => dialog().getByLabel('The same file', { exact: true }).setInputFiles(file);
  const item = (at) => t.author.media.get({ site: 'a', item: at });
  const isStored = async (key) => (await openStore(config).head(key)).status === 'ok';

  async function onDisk(name, bytes) {
    const file = path.join(folder, name);
    await writeFile(file, bytes);
    return file;
  }

  async function open(at) {
    await page.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await page.locator(`[data-item="${at}"]`).getByRole('link').click();
    await button(drawer(), 'Store the file again…').click();
  }

  async function close() {
    await button(dialog(), 'Close').last().click();
    await dialog().waitFor({ state: 'detached' });
    await button(drawer(), 'Close').click();
    await drawer().waitFor({ state: 'detached' });
  }

  before(async () => {
    t = await mediaSites({ ids: ['a'] });
    files.talk = (await placed(t, 'talks/first', talk, { original: 'zip' })).file;
    files.greeting = (await placed(t, 'voice/greeting', greeting, { ext: 'mp3' })).file;
    ({ store: config } = await t.runtime.siteSettings('a'));
    folder = await mkdtemp(path.join(tmpdir(), 'foliwake-again-'));
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
    page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: 'light' });
    page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    page.on('pageerror', (error) => problems.push(String(error)));
    page.on('request', (r) => r.method() === 'PUT' && sent.push(new URL(r.url()).pathname));
    await signInBrowser(page, admin);
    await page.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  test('another file is told apart before anything is sent, by its size or by its content', async () => {
    await open('talks/first');
    await choose(await onDisk('short.zip', talk.subarray(1)));
    await dialog().getByText('This is another file.').waitFor();
    await dialog().getByText('It has 20,971,519 bytes, and version 1 has 20,971,520 bytes.').waitFor();
    const changed = Buffer.from(talk);
    changed[changed.length - 1] ^= 1;
    await choose(await onDisk('changed.zip', changed));
    await dialog()
      .getByText(/Its size is the same, its content is not\./)
      .waitFor();
    assert.equal(await dialog().getByRole('button', { name: 'store it again' }).count(), 0);
    assert.deepEqual(sent, []);
    await close();
  });

  test('a file whose reading was given up says nothing over the one that was chosen after it', async () => {
    await open('talks/first');
    await page.evaluate(() => {
      const { arrayBuffer } = Blob.prototype;
      const goOn = new Promise((resolve) => (window.goOn = resolve));
      Blob.prototype.arrayBuffer = async function held() {
        window.isHeld = true;
        await goOn;
        return arrayBuffer.call(this);
      };
      window.asBefore = () => (Blob.prototype.arrayBuffer = arrayBuffer);
    });
    await choose(await onDisk('slow.zip', talk));
    await page.waitForFunction(() => window.isHeld);
    await dialog().getByText('Reading the file… 0%').waitFor();
    await choose(await onDisk('short.zip', talk.subarray(1)));
    await dialog().getByText('This is another file.').waitFor();
    await page.evaluate(async () => {
      window.goOn();
      window.asBefore();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    assert.match(await dialog().innerText(), /short\.zip/);
    assert.match(await dialog().innerText(), /This is another file\./);
    await close();
  });

  test('the same file under any name goes back in parts, and the item stays as it is', async () => {
    const before = await item('talks/first');
    const key = `media/${files.talk.sha256}.fwdl`;
    await bucketAdmin(config).remove([key]);
    assert.equal(await isStored(key), false);
    await open('talks/first');
    await choose(await onDisk('any name.bin', talk));
    let release;
    const released = new Promise((resolve) => (release = resolve));
    await page.route(/\/parts\/2$/, async (route) => {
      await released;
      await route.continue();
    });
    await dialog().getByRole('button', { name: 'store it again' }).click();
    await dialog().getByText('Sending the file… 80%').waitFor();
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '10-store-again.png') });
    release();
    await dialog().getByText('The file was brought back.').waitFor();
    assert.equal(await isStored(key), true);
    assert.deepEqual(await item('talks/first'), before);
    assert.equal(sent.length, 2);
    await close();
  });

  test('an upload that only has to be ended says that the file is back; no verdict is no refusal', async () => {
    const key = `media/${files.talk.sha256}.fwdl`;
    await bucketAdmin(config).remove([key]);
    await open('talks/first');
    await choose(await onDisk('talk.zip', talk));
    const ends = /\/uploads\/[^/]+\/complete$/;
    const error = { code: 'FILE_CHECK_WAIT_TIMEOUT', message: 'not in time' };
    await page.route(ends, (route) => route.fulfill({ status: 409, json: { error } }));
    await dialog().getByRole('button', { name: 'store it again' }).click();
    await dialog().getByText('It is not known whether the file was stored.').waitFor();
    await page.unroute(ends);
    sent.length = 0;
    await dialog().getByRole('button', { name: 'Look again' }).click();
    await dialog().getByText('The file was brought back.').waitFor();
    assert.deepEqual(sent, [], 'the server had every part');
    assert.equal(await isStored(key), true);
    const refusals = problems.filter((text) => /status of 409/.test(text));
    assert.equal(refusals.length, 1, 'the browser logs the refusal above as a failed load');
    problems.splice(problems.indexOf(refusals[0]), 1);
    await close();
  });

  test('a file the storage has is not sent, and one it lost goes back whole when it is small', async () => {
    const key = `media/${files.greeting.sha256}.mp3`;
    const file = await onDisk('greeting.mp3', greeting);
    await open('voice/greeting');
    await choose(file);
    sent.length = 0;
    await dialog().getByRole('button', { name: 'store it again' }).click();
    await dialog().getByText('The storage has this file.').waitFor();
    assert.deepEqual(sent, []);
    await close();
    await bucketAdmin(config).remove([key]);
    await open('voice/greeting');
    await choose(file);
    await dialog().getByRole('button', { name: 'store it again' }).click();
    await dialog().getByText('The file was brought back.').waitFor();
    assert.equal(await isStored(key), true);
    await close();
    assert.deepEqual(problems, []);
  });
});
