// Files that are no pictures in the upload dialog of Media, in Chrome against a real `foliwake admin` and real sites on
// local folders: what is refused before a byte is read, large files in parts with their progress, stopped, lost,
// continued after a reload and given up, the limit of a minute, the keyboard and a phone. FOLIWAKE_SHOTS=<folder> keeps
// screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { mediaSites } from '../core/media-site.js';
import { mp3Bytes } from '../files/upload-helpers.js';
import { launchBrowser } from '../helpers/browser.js';
import { smallVideo } from '../helpers/video.js';
import { fileFor, picture } from './media-pictures.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
const WIDE = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const MiB = 1024 * 1024;
const PARTS = /\/media\/files\/uploads\/[^/]+\/parts\/(\d+)$/;

describe('Media, uploads of any file', { timeout: 280_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  let folder;
  const problems = [];
  /** Every request that sends or gives up bytes: its method and path. */
  const sent = [];

  async function open(viewport, site = 'a') {
    const context = await browser.newContext({ viewport, colorScheme: 'light', hasTouch: viewport === PHONE });
    const opened = await context.newPage();
    const isExpected = (m) => /status of (4\d\d|5\d\d)|net::ERR_/.test(m.text());
    opened.on('console', (m) => m.type() === 'error' && !isExpected(m) && problems.push(m.text()));
    opened.on('pageerror', (error) => problems.push(String(error)));
    opened.on('request', (r) => {
      if (['PUT', 'DELETE'].includes(r.method())) sent.push(`${r.method()} ${new URL(r.url()).pathname}`);
    });
    await signInBrowser(opened, admin);
    await opened.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
    await opened.evaluate((id) => (window.location.hash = `#/sites/${id}/media`), site);
    await opened.getByRole('heading', { level: 1, name: 'Media' }).waitFor();
    return opened;
  }

  async function shot(name, of = page) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await of.waitForTimeout(400);
    await of.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }

  const dialogOf = (of = page) => of.getByTestId('media-upload');
  const row = (file, of = page) => dialogOf(of).locator(`[data-file="${file}"]`);
  const button = (name, of = page) => dialogOf(of).getByRole('button', { name, exact: true });
  const says = (file, text, of = page) => row(file, of).getByText(text).waitFor();
  const choose = (files, of = page) => of.getByLabel('Files to upload').setInputFiles(files);
  const openDialog = (of = page) => of.getByRole('button', { name: 'Upload files' }).first().click();
  const close = async () => {
    await button('Close').click();
    await dialogOf().waitFor({ state: 'detached' });
  };
  const catalogItem = (at, site = 'a') => t.author.media.get({ site, item: at });
  const partsSent = () => sent.flatMap((each) => PARTS.exec(each)?.[1] ?? []).map(Number);

  /** A file on the disk, as a person chooses one: the browser reads it only as the page asks. */
  async function onDisk(name, bytes) {
    const file = path.join(folder, name);
    await writeFile(file, bytes);
    return file;
  }

  /** Holds the requests of a part until `release`; `asked` settles with the first. */
  async function holdPart(n, of = page) {
    let release;
    let ask;
    const released = new Promise((resolve) => (release = resolve));
    const asked = new Promise((resolve) => (ask = resolve));
    const url = new RegExp(`/media/files/uploads/[^/]+/parts/${n}$`);
    await of.route(url, async (route) => {
      ask();
      await released;
      await route.continue().catch(() => {});
    });
    return {
      asked,
      release: async () => {
        release();
        await of.unroute(url);
      },
    };
  }

  before(async () => {
    t = await mediaSites({ ids: ['a', 'b'], files: { b: { allow: ['video'] } } });
    folder = await mkdtemp(path.join(tmpdir(), 'foliwake-upload-'));
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
    page = await open(WIDE);
  });
  afterEach(async (each) => {
    if (each.passed) return;
    await shot(`failed-${each.name.slice(0, 40).replaceAll(' ', '-')}`).catch(() => {});
    await page.context().close();
    page = await open(WIDE);
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  test('one dialog takes pictures and every other file, and refuses by the rule of the server', async () => {
    await openDialog();
    await shot('01-choose');
    await choose([
      fileFor('Harbour.png', await picture('harbour')),
      fileFor('Greeting.mp3', mp3Bytes(4000)),
      fileFor('Manual.pdf', Buffer.from('%PDF-1.7 a manual')),
      fileFor('prices.csv', Buffer.from('a,b\n1,2\n')),
      fileFor('page.html', Buffer.from('<script>alert(1)</script>')),
      fileFor('turn.mp4', smallVideo()),
      fileFor('empty.txt', Buffer.alloc(0)),
    ]);
    await choose(await onDisk('long.mp3', mp3Bytes(21 * MiB)));
    await says('Manual.pdf', 'New file, only to be downloaded');
    await says('page.html', 'New file, only to be downloaded');
    await says('Harbour.png', 'New picture');
    await says('Greeting.mp3', 'New file');
    await says('empty.txt', 'The file is empty.');
    await says('turn.mp4', /"files\.allow" of the site does not name "video"\.$/);
    await says('long.mp3', /at most 20 MB .*"files\.limits\.audio\.maxBytes" raises that/);
    assert.deepEqual(sent, [], 'nothing was sent before');
    await shot('02-chosen');

    await button('Leave out turn.mp4').click();
    await button('Leave out empty.txt').click();
    await button('Upload 5 files').waitFor();
    await row('long.mp3').getByRole('button', { name: 'Leave out long.mp3' }).focus();
    await page.keyboard.press('Shift+Tab');
    const inFocus = () => page.evaluate(() => document.activeElement.getAttribute('aria-label'));
    assert.equal(await inFocus(), 'Add it unchecked, only to be downloaded: long.mp3');
    await page.keyboard.press('Enter');
    await says('long.mp3', 'New file, only to be downloaded');
    const isInRow = await row('long.mp3').evaluate((element) => element.contains(document.activeElement));
    assert.ok(isInRow, 'the focus stays in the row');
    await button('Upload 6 files').focus();
    await page.keyboard.press('Enter');
    await says('long.mp3', 'Saved as long');
    await dialogOf().getByTestId('upload-heard').getByText('long.mp3: Saved as long').waitFor({ state: 'attached' });
    const isAtFoot = () => page.evaluate(() => document.activeElement.closest('[data-foot]') !== null);
    assert.ok(await isAtFoot(), 'the focus is on a button again');
    await shot('03-saved');
    await close();

    const kinds = {};
    for (const at of ['harbour', 'greeting', 'manual', 'prices', 'page', 'long']) kinds[at] = await catalogItem(at);
    const told = Object.entries(kinds).map(([at, { kind, versions }]) => [at, kind, versions[0].original]);
    assert.deepEqual(told, [
      ['harbour', 'image', null],
      ['greeting', 'audio', null],
      ['manual', 'file', 'pdf'],
      ['prices', 'text', null],
      ['page', 'file', 'html'],
      ['long', 'file', 'mp3'],
    ]);
    assert.equal(kinds.manual.title, 'Manual');
    assert.match(sent[0], /^PUT \/api\/sites\/a\/files\/[0-9a-f]{64}\.png$/, 'a picture goes the way it always went');
  });

  test('a file that is not what its name says is refused when it is sent, and can be kept as it is', async () => {
    await openDialog();
    await choose([fileFor('broken.mp3', Buffer.from('this is no recording'))]);
    await button('Upload 1 file').click();
    await says('broken.mp3', /^Not saved: /);
    assert.doesNotMatch(await row('broken.mp3').innerText(), /fwdl/, 'no words that are meant for a program');
    await row('broken.mp3').getByRole('button', { name: 'Add it unchecked, only to be downloaded' }).click();
    await says('broken.mp3', 'New file, only to be downloaded');
    await button('Upload 1 file').click();
    await says('broken.mp3', 'Saved as broken');
    await close();
  });

  test('a copy of a file that is there is told before it is sent', async () => {
    const before = sent.length;
    await openDialog();
    await choose([fileFor('again.pdf', Buffer.from('%PDF-1.7 a manual'))]);
    await says('again.pdf', 'The same file as manual, which is used instead.');
    await row('again.pdf').getByLabel('Keep it as a separate file').waitFor();
    await button('Cancel').click();
    assert.equal(sent.length, before);
  });

  test('a large file goes in parts: stopped, it goes on where it was, also after a reload', async () => {
    const file = await onDisk('Lecture.zip', randomBytes(50 * MiB));
    sent.length = 0;
    await openDialog();
    await choose(file);
    const second = await holdPart(2);
    await button('Upload 1 file').click();
    await second.asked;
    await says('Lecture.zip', 'Sending the file… 32%');
    await shot('04-sending');
    await button('Stop').click();
    await second.release();
    await says('Lecture.zip', 'Stopped at 32%. Upload again to go on from there.');
    await shot('05-stopped');
    assert.deepEqual(partsSent(), [1, 2]);

    const third = await holdPart(3);
    await button('Upload 1 file').click();
    await third.asked;
    await page.reload();
    await third.release();
    await openDialog();
    await choose(file);
    sent.length = 0;
    await button('Upload 1 file').click();
    await says('Lecture.zip', 'Saved as lecture');
    assert.deepEqual(partsSent(), [3, 4], 'the server had the first two');
    await close();
    const { versions } = await catalogItem('lecture');
    assert.deepEqual([versions[0].bytes, versions[0].original], [50 * MiB, 'zip']);
  });

  test('a connection that breaks is told in plain words, and the upload goes on', async () => {
    sent.length = 0;
    await openDialog();
    await choose(await onDisk('Film.zip', randomBytes(20 * MiB)));
    const url = /\/media\/files\/(batch|uploads\/[^/]+\/parts\/2)$/;
    let isCut = false;
    await page.route(url, async (route) => {
      if (route.request().method() === 'PUT') isCut = true;
      return isCut ? route.abort() : route.continue();
    });
    await button('Upload 1 file').click();
    await says('Film.zip', 'Not saved: The connection was lost. Upload again to go on where it stopped.');
    await shot('06-lost');
    await page.unroute(url);
    sent.length = 0;
    await button('Upload 1 file').click();
    await says('Film.zip', 'Saved as film');
    assert.deepEqual(partsSent(), [2]);
    await close();
  });

  test('a file that is left out after it was sent in part is given up at the server', async () => {
    sent.length = 0;
    await openDialog();
    await choose(await onDisk('Unwanted.zip', randomBytes(20 * MiB)));
    const second = await holdPart(2);
    await button('Upload 1 file').click();
    await second.asked;
    await button('Stop').click();
    await second.release();
    await says('Unwanted.zip', 'Leaving it out also ends the upload of this file in your other tabs.');
    const uploads = /\/media\/files\/uploads\/[^/]+$/;
    const refused = /^The server still has a part of this file: .* Leave it out again, or keep it\.$/;
    const page200 = { status: 200, contentType: 'text/html', body: '<p>a proxy</p>' };
    const gone404 = { status: 404, contentType: 'application/json', body: '{"error":{"code":"NOT_FOUND"}}' };
    const answers = {
      'a lost connection': (route) => route.abort(),
      'an answer of something else': (route) => route.fulfill(page200),
      'an address nobody knows': (route) => route.fulfill(gone404),
      'a state that is no end': (route) => route.fulfill({ status: 200, json: { state: 'pending' } }),
      'no answer at all': () => {},
    };
    for (const answer of Object.values(answers)) {
      await page.route(uploads, answer);
      await button('Leave out Unwanted.zip').click();
      await says('Unwanted.zip', refused);
      await page.unroute(uploads);
    }
    await shot('09-not-left-out');
    await choose([fileFor('Wanted.txt', Buffer.from('wanted'))]);
    await button('Upload 1 file').click();
    await says('Wanted.txt', 'Saved as wanted');
    await says('Unwanted.zip', refused);
    await row('Unwanted.zip').getByRole('button', { name: 'Keep it: Unwanted.zip' }).click();
    await says('Unwanted.zip', /^Stopped at \d+%/);
    await button('Upload 1 file').waitFor();
    const gone = page.waitForResponse((response) => response.request().method() === 'DELETE');
    await button('Leave out Unwanted.zip').click();
    const response = await gone;
    assert.deepEqual([response.status(), (await response.json()).state], [200, 'aborted']);
    await row('Unwanted.zip').waitFor({ state: 'detached' });
    await button('Close').click();
  });

  test('a busy server and the limit of a minute are waited out, for a picture and for any file', async () => {
    await openDialog();
    await choose([
      fileFor('patient.png', await picture('dunes')),
      fileFor('patient.txt', Buffer.from('a patient text')),
    ]);
    const refusals = [
      [503, 'FILE_UPLOADS_BUSY'],
      [429, 'RATE_LIMITED'],
    ];
    const tries = new Map();
    const url = /\/api\/sites\/a\/(media\/)?files\/[0-9a-f]{64}\./;
    await page.route(url, async (route) => {
      const { pathname } = new URL(route.request().url());
      const before = tries.get(pathname) ?? [];
      tries.set(pathname, [...before, Date.now()]);
      if (before.length === refusals.length) return route.continue();
      const [status, code] = refusals[before.length];
      return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: { code } }) });
    });
    await button('Upload 2 files').click();
    await says('patient.png', 'Sending the file…');
    await row('patient.txt').getByText('Saved as patient-2').waitFor({ timeout: 90_000 });
    await says('patient.png', 'Saved as patient');
    await page.unroute(url);
    assert.equal(tries.size, 2);
    for (const [first, second, third] of tries.values()) {
      assert.ok(second - first >= 4900 && third - second >= 14_900, 'it waits before it tries again');
    }
    await close();
  });

  test('the page answers while a very large file is read', async () => {
    const file = await onDisk('huge.zip', randomBytes(300 * MiB));
    await openDialog();
    await page.evaluate(() => {
      window.longest = 0;
      new PerformanceObserver((list) => {
        for (const { duration } of list.getEntries()) window.longest = Math.max(window.longest, duration);
      }).observe({ type: 'longtask' });
      const { arrayBuffer } = Blob.prototype;
      window.reads = { now: 0, most: 0, largest: 0 };
      Blob.prototype.arrayBuffer = async function read() {
        window.reads.now += 1;
        window.reads.most = Math.max(window.reads.most, window.reads.now);
        window.reads.largest = Math.max(window.reads.largest, this.size);
        try {
          return await arrayBuffer.call(this);
        } finally {
          window.reads.now -= 1;
        }
      };
    });
    await choose(file);
    await says('huge.zip', /Reading the file… [1-9]\d?%/);
    await dialogOf().getByLabel('Folder').fill('talks');
    await shot('07-reading');
    await button('Upload 1 file').waitFor();
    await dialogOf().locator('[data-verdict="send"]').waitFor({ timeout: 60_000 });
    const longest = await page.evaluate(() => window.longest);
    assert.ok(longest < 200, `the page did not answer for ${longest} ms`);
    const { most, largest } = await page.evaluate(() => window.reads);
    assert.deepEqual([most, largest], [1, MiB], 'one piece in memory at a time');
    await button('Cancel').click();
    await page.getByTestId('leave-dialog').getByRole('button', { name: 'Leave', exact: true }).click();
  });

  test('a question the server cannot answer is asked again', async () => {
    await openDialog();
    const url = /\/api\/rpc\/media\.createPlan/;
    await page.route(url, (route) => route.abort());
    await choose([fileFor('later.txt', Buffer.from('later'))]);
    await dialogOf().getByText('The server could not be asked about the files.').waitFor();
    await page.unroute(url);
    await button('Try again').click();
    await says('later.txt', 'New file');
    await button('Leave out later.txt').click();
    await button('Cancel').click();
  });

  test('on a phone, on a site that allows videos', async () => {
    const phone = await open(PHONE, 'b');
    const lists = /\/api\/rpc\/media\.list/;
    await phone.getByTestId('media-empty').getByRole('button', { name: 'Upload files' }).click();
    let answer;
    const answered = new Promise((resolve) => (answer = resolve));
    await phone.route(lists, async (route) => {
      await answered;
      await route.continue();
    });
    await choose(
      [fileFor('A left turn.mp4', smallVideo()), fileFor('long name '.repeat(6) + '.docx', Buffer.from('x'))],
      phone,
    );
    await says('A left turn.mp4', 'New file', phone);
    await phone.getByTestId('first-video').getByText('Looking whether the site has a video already').waitFor();
    assert.ok(await button('Upload 2 files', phone).isDisabled(), 'nothing is sent before that is known');
    answer();
    await phone.getByTestId('first-video').getByText('The first video in Media cannot be undone.').waitFor();
    await phone.unroute(lists);
    await button('Upload 2 files', phone).waitFor();
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await shot('08-phone', phone);
    await button('Upload 2 files', phone).click();
    await says('A left turn.mp4', 'Saved as a-left-turn', phone);
    await button('Close', phone).click();
    assert.equal((await catalogItem('a-left-turn', 'b')).kind, 'video');
    await openDialog(phone);
    await choose([fileFor('Another turn.mp4', smallVideo('2'))], phone);
    await button('Upload 1 file', phone).waitFor();
    await phone.waitForLoadState('networkidle');
    assert.equal(await phone.getByTestId('first-video').innerText(), '', 'there is one now');
    await button('Leave out Another turn.mp4', phone).click();
    await phone.route(lists, (route) => route.abort());
    await choose([fileFor('A third turn.mp4', smallVideo('3'))], phone);
    await phone.getByTestId('first-video').getByText('did not say whether this site has a video').waitFor();
    assert.equal(await button('Upload 1 file', phone).isDisabled(), false);
    await phone.unroute(lists);
    await button('Leave out A third turn.mp4', phone).click();

    let release;
    const released = new Promise((resolve) => (release = resolve));
    const files = /\/media\/files\/[0-9a-f]{64}\.txt$/;
    await phone.route(files, async (route) => {
      await released;
      await route.continue();
    });
    await choose([fileFor('slow.txt', Buffer.from('slow'))], phone);
    await button('Upload 1 file', phone).click();
    await says('slow.txt', 'Sending the file…', phone);
    await choose([fileFor('Late turn.mp4', smallVideo('4'))], phone);
    await row('Late turn.mp4', phone).getByText('Looking for copies…').waitFor();
    release();
    await says('slow.txt', 'Saved as slow', phone);
    await button('Upload 1 file', phone).waitFor();
    await says('Late turn.mp4', 'New file', phone);
    await phone.unroute(files);
    await phone.context().close();
  });

  test('a picture that is only downloaded is called a file, with what that means', async () => {
    await openDialog();
    const large = await onDisk('Poster.jpg', randomBytes(21 * MiB));
    await choose(large);
    await row('Poster.jpg').getByRole('button', { name: 'Add it unchecked, only to be downloaded' }).click();
    await button('Upload 1 file').waitFor();
    await dialogOf().getByText('Anybody who has the address can download').waitFor();
    await button('Leave out Poster.jpg').click();
    await button('Cancel').click();
  });

  test('files are not taken where the catalog cannot be read', async () => {
    const other = await open(WIDE, 'a');
    const url = /\/api\/rpc\/media\./;
    await other.route(url, (route) => route.abort());
    await other.reload();
    await other.getByTestId('media-failed').waitFor();
    const dropped = await other.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['x'], 'x.txt'));
      return transfer;
    });
    await other.getByTestId('media-screen').dispatchEvent('drop', { dataTransfer: dropped });
    assert.equal(await dialogOf(other).count(), 0);
    await other.context().close();
  });

  test('no console error, and no page breaks the content policy', () => {
    assert.deepEqual(problems, []);
  });
});
