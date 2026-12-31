// Models (.glb) of Media in Chrome against a real `foliwake admin`, under its real Content-Security-Policy: nothing is
// fetched before a person asks, a model is turned and zoomed, it is drawn only when it moves, one is open at a time and
// gives everything back, and a file that is not shown says why while the rest of the details goes on.
// FOLIWAKE_SHOTS=<folder> keeps screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

import sharp from 'sharp';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { mediaSites, newRequest, placed } from '../core/media-site.js';
import { launchBrowser } from '../helpers/browser.js';
import { looksSame } from '../helpers/looks.js';
import { boxModel, boxParts, glb, packedBoxModel, picturedBox } from '../helpers/model.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
const CONTENTS = '2 m wide, 1 m high, 4 m deep · 12 triangles · 1 material · no animations';

/** A box with one corner moved to `x`. */
function boxWithCornerAt(x) {
  const { description, binary } = boxParts();
  const moved = Buffer.from(binary);
  moved.writeFloatLE(x, 0);
  return glb(description, moved);
}

function boxWithPartElsewhere() {
  const { description, binary } = boxParts();
  description.images = [{ uri: 'https://example.com/picture.png' }];
  return glb(description, binary);
}

/** A box with a picture that has the right beginning and nothing behind it. */
async function boxWithBrokenPicture() {
  const red = { create: { width: 64, height: 64, channels: 3, background: 'red' } };
  const picture = await sharp(red).png().toBuffer();
  return picturedBox(Buffer.concat([picture.subarray(0, 33), Buffer.alloc(40)]));
}

/**
 * Runs in the page before its own code: keeps every drawing context, counts what is drawn, and remembers without
 * holding them the numbers of the shapes that were given to the graphics card, and the addresses made for pictures.
 */
function watchDrawing() {
  window.drawing = { contexts: new Set(), draws: 0, shapes: [], addresses: new Set() };
  const { bufferData } = WebGL2RenderingContext.prototype;
  WebGL2RenderingContext.prototype.bufferData = function (target, data, ...more) {
    if (ArrayBuffer.isView(data)) window.drawing.shapes.push(new WeakRef(data));
    return bufferData.call(this, target, data, ...more);
  };
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = (what) => {
    const address = createObjectURL.call(URL, what);
    window.drawing.addresses.add(address);
    return address;
  };
  URL.revokeObjectURL = (address) => {
    window.drawing.addresses.delete(address);
    revokeObjectURL.call(URL, address);
  };
  const { getContext } = HTMLCanvasElement.prototype;
  HTMLCanvasElement.prototype.getContext = function (...asked) {
    const context = getContext.apply(this, asked);
    if (context instanceof WebGL2RenderingContext) window.drawing.contexts.add(context);
    return context;
  };
  for (const name of ['drawElements', 'drawArrays']) {
    const draw = WebGL2RenderingContext.prototype[name];
    WebGL2RenderingContext.prototype[name] = function (...what) {
      window.drawing.draws += 1;
      return draw.apply(this, what);
    };
  }
}

describe('Media, models', { timeout: 200_000 }, () => {
  let t;
  let admin;
  let browser;
  let page;
  let problems;
  let requests;

  const drawer = () => page.getByTestId('media-drawer');
  const versions = () => drawer().getByTestId('media-versions');
  const stage = (n) => drawer().getByRole('application', { name: new RegExp(`version ${n} in 3D`) });
  const button = (within, name) => within.getByRole('button', { name, exact: true });
  const look = () =>
    drawer()
      .getByRole('button', { name: /^Look at the model/ })
      .first();
  const lookAt = (n) => versions().getByRole('button', { name: new RegExp(`^Look at the model of version ${n} `) });
  const contents = () => drawer().getByTestId('media-model-contents').filter({ hasText: /./ });
  const openContexts = () =>
    page.evaluate(() => [...window.drawing.contexts].filter((context) => !context.isContextLost()).length);
  const heldAddresses = () => page.evaluate(() => window.drawing.addresses.size);
  /** Shapes that something in the page can still reach. */
  async function shapesInMemory() {
    const client = await page.context().newCDPSession(page);
    await settled();
    await client.send('HeapProfiler.collectGarbage');
    await client.detach();
    return page.evaluate(() => window.drawing.shapes.filter((shape) => shape.deref() !== undefined).length);
  }
  /** Everything a model took is given back: its context, its canvas and its memory. */
  async function nothingIsLeft() {
    assert.equal(await openContexts(), 0);
    assert.equal(await page.locator('canvas').count(), 0);
    assert.equal(await shapesInMemory(), 0);
  }
  const hasFocus = (locator) => locator.evaluate((el) => el === document.activeElement);
  const draws = () => page.evaluate(() => window.drawing.draws);
  const settled = () => page.waitForTimeout(300);

  /** What is seen of a model, once it stands still; without its edge, where the focus is marked. */
  async function seen(n) {
    await settled();
    const { x, y, width, height } = await stage(n).boundingBox();
    const edge = 10;
    return page.screenshot({ clip: { x: x + edge, y: y + edge, width: width - 2 * edge, height: height - 2 * edge } });
  }

  async function open(at) {
    await page.evaluate(() => (window.location.hash = '#/sites/a/media'));
    await page.locator(`[data-item="${at}"]`).getByRole('link').click();
    await versions().waitFor();
  }

  async function shot(name) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }

  before(async () => {
    t = await mediaSites({ ids: ['a'] });
    const model = (at, bytes, more) => placed(t, at, bytes, { original: 'glb', ...more });
    const { id } = await model('models/box', boxModel());
    const file = await t.upload('a', await packedBoxModel(), 'fwdl', 'media/files');
    const change = { site: 'a', request: newRequest(), item: `~${id}`, rev: 1 };
    await t.author.media.addVersion({ ...change, file: { ...file, original: 'glb' } });
    const blue = { create: { width: 64, height: 64, channels: 3, background: '#0000ff' } };
    await model('models/pictured', picturedBox(await sharp(blue).png().toBuffer()));
    await model('models/badpicture', await boxWithBrokenPicture());
    await model('models/broken', Buffer.from('no model at all'));
    await model('models/elsewhere', boxWithPartElsewhere());
    await model('models/nowhere', boxWithCornerAt(Number.NaN));
    await model('models/far', boxWithCornerAt(1e30));
    await model('models/lost', boxModel([1, 1, 1]), { stored: null });
    admin = await startAdmin(t.project.file);
    browser = await launchBrowser();
  });
  after(async () => {
    await browser?.close();
    await admin?.stop();
    await t?.close();
  });
  beforeEach(async () => {
    await page?.close();
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    problems = [];
    requests = [];
    page.on('console', (m) => ['error', 'warning'].includes(m.type()) && problems.push(m.text()));
    page.on('pageerror', (error) => problems.push(String(error)));
    page.on('request', (request) => requests.push(request.url()));
    await page.addInitScript(watchDrawing);
    await signInBrowser(page, admin);
  });

  const isOfModel = (url) => /show-model|\/versions\/\d+$/.test(url);

  test('nothing is fetched before a person asks, and then nothing from elsewhere', async () => {
    await open('models/box');
    assert.match(await look().innerText(), /Look at the model\s+\d+(\.\d)? KB|Look at the model\s+\d+ bytes/);
    assert.equal(
      await drawer()
        .getByRole('button', { name: /^Look at the model/ })
        .count(),
      3,
    );
    await settled();
    assert.deepEqual(requests.filter(isOfModel), []);
    assert.equal(await openContexts(), 0);
    await shot('model-closed');
    await look().click();
    await contents().waitFor();
    assert.equal(await contents().innerText(), CONTENTS);
    await settled();
    await shot('model-shown');
    assert.equal(requests.filter(isOfModel).length, 2, 'the library and the file');
    const own = (url) => url.startsWith(admin.origin) || url.startsWith(`blob:${admin.origin}`);
    assert.deepEqual(
      requests.filter((url) => !own(url)),
      [],
    );
    assert.deepEqual(problems, []);
  });

  test('it turns and zooms by keys, buttons, a drag and the wheel, and is drawn only then', async () => {
    await open('models/box');
    await look().focus();
    await page.keyboard.press('Enter');
    await contents().waitFor();
    assert.ok(await stage(2).evaluate((el) => el === document.activeElement), 'the model has the focus');
    const first = await seen(2);
    const changes = async (act, what) => {
      const earlier = await seen(2);
      await act();
      assert.ok(!(await looksSame(earlier, await seen(2))), what);
    };
    for (const key of ['ArrowRight', 'ArrowUp', '+', '-', 'ArrowLeft']) {
      await changes(() => page.keyboard.press(key), key);
    }
    await page.keyboard.press('0');
    assert.ok(await looksSame(first, await seen(2)), '0 is the first view');
    await changes(() => button(drawer(), 'Zoom in').click(), 'the button');
    const { x, y } = await stage(2).boundingBox();
    await page.mouse.move(x + 100, y + 100);
    await changes(async () => {
      await page.mouse.down();
      await page.mouse.move(x + 220, y + 140, { steps: 4 });
      await page.mouse.up();
    }, 'a drag');
    await changes(() => page.mouse.wheel(0, -200), 'the wheel');
    await button(drawer(), 'Reset view').click();
    assert.ok(await looksSame(first, await seen(2)), 'the button is the first view');

    const drawn = await draws();
    await page.waitForTimeout(600);
    assert.equal(await draws(), drawn, 'nothing is drawn while nothing moves');
  });

  test('two fingers zoom', async () => {
    await open('models/box');
    await look().click();
    await contents().waitFor();
    const before = await seen(2);
    const { x, y } = await stage(2).boundingBox();
    const client = await page.context().newCDPSession(page);
    const touch = (type, apart) => {
      const touchPoints = apart === null ? [] : [-apart, apart].map((dx, id) => ({ x: x + 250 + dx, y: y + 150, id }));
      return client.send('Input.dispatchTouchEvent', { type, touchPoints });
    };
    await touch('touchStart', 30);
    for (const apart of [50, 70, 90]) await touch('touchMove', apart);
    await touch('touchEnd', null);
    const nearer = await seen(2);
    assert.ok(!(await looksSame(before, nearer)));
    await shot('model-pinched');
    assert.deepEqual(problems, []);
  });

  test('the wheel moves the page over a model without the focus', async () => {
    await open('models/box');
    await look().click();
    await contents().waitFor();
    await drawer().getByLabel('Title').focus();
    const before = await seen(2);
    const { x, y } = await stage(2).boundingBox();
    await page.mouse.move(x + 100, y + 100);
    await page.mouse.wheel(0, 120);
    await settled();
    const scrolled = await drawer()
      .locator('[data-slot="drawer-body"]')
      .evaluate((el) => el.scrollTop);
    assert.ok(scrolled > 0);
    await stage(2).scrollIntoViewIfNeeded();
    assert.ok(await looksSame(before, await seen(2)));
  });

  test('another version takes the place of the first, looked at from the same side', async () => {
    await open('models/box');
    await look().click();
    await contents().waitFor();
    for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowRight');
    await lookAt(1).click();
    await stage(1).locator('canvas').waitFor();
    await contents().waitFor();
    assert.equal(await stage(2).count(), 0);
    assert.equal(await openContexts(), 1);
    const kept = await seen(1);
    await shot('model-version');
    await page.keyboard.press('0');
    assert.ok(!(await looksSame(kept, await seen(1))), 'the view was that of the other version');
    await button(versions(), 'Close the model').click();
    assert.ok(await hasFocus(lookAt(1)), 'the focus is back');
    await nothingIsLeft();
  });

  test('closing the details gives everything back', async () => {
    await open('models/box');
    await look().click();
    await contents().waitFor();
    assert.equal(await openContexts(), 1);
    assert.ok((await shapesInMemory()) > 0, 'its shape is seen by the test while it is open');
    await button(drawer(), 'Close').click();
    await drawer().waitFor({ state: 'detached' });
    await nothingIsLeft();
    const drawn = await draws();
    await page.setViewportSize({ width: 1000, height: 700 });
    await settled();
    assert.equal(await draws(), drawn);
    assert.deepEqual(problems, []);
  });

  test('one that is on its way can be stopped', async () => {
    let answer;
    const isAsked = new Promise((resolve) => (answer = resolve));
    await page.route(/\/versions\/2$/, answer);
    await open('models/box');
    await look().click();
    const route = await isAsked;
    await button(drawer(), 'Stop loading').click();
    assert.ok(await look().evaluate((el) => el === document.activeElement), 'the focus is back');
    await route.continue().catch(() => {});
    await settled();
    assert.equal(await openContexts(), 0);
    assert.equal(await contents().count(), 0);
    assert.equal(await drawer().getByRole('alert').filter({ hasText: /./ }).count(), 0);
  });

  test('a picture on it is shown under the policy of the page', async () => {
    await open('models/pictured');
    await look().click();
    await contents().waitFor();
    const { channels } = await sharp(await seen(1)).stats();
    const [red, , blue] = channels;
    assert.ok(blue.max > 150 && red.min < 60, 'the blue of the picture');
    assert.deepEqual(problems, []);
  });

  for (const [at, reason] of [
    ['broken', /The file is damaged/],
    ['elsewhere', /Parts of it are in other files/],
    ['badpicture', /A picture in it is damaged/],
    ['nowhere', /no place that could be drawn/],
    ['far', /too far apart/],
    ['lost', /not in the storage|storage/],
  ]) {
    test(`one that is not shown says why, and the rest goes on (${at})`, async () => {
      await open(`models/${at}`);
      await look().click();
      const said = drawer().getByRole('alert').filter({ hasText: 'Version 1 is not shown.' });
      await said.waitFor();
      assert.match(await said.innerText(), reason);
      assert.equal(await openContexts(), 0);
      assert.equal(await heldAddresses(), 0);
      assert.ok(await hasFocus(button(drawer(), 'Try again')));
      assert.deepEqual(
        requests.filter((url) => url.includes('example.com')),
        [],
      );
      await drawer().getByLabel('Title').fill(`The ${at} one`);
      await button(drawer(), 'Save description').click();
      await drawer().getByText('Saved', { exact: true }).waitFor();
      if (at === 'broken') await shot('model-refused');
    });
  }

  test('a context that the browser takes away, and another try', async () => {
    await open('models/box');
    await look().click();
    await contents().waitFor();
    await page.evaluate(() => {
      const [context] = window.drawing.contexts;
      context.getExtension('WEBGL_lose_context').loseContext();
    });
    await drawer().getByText('The browser took the graphics memory away').waitFor();
    assert.ok(await hasFocus(button(drawer(), 'Try again')));
    await nothingIsLeft();
    await button(drawer(), 'Try again').click();
    await contents().waitFor();
    assert.equal(await openContexts(), 1);
  });

  const undrawn = () => drawer().getByText('Version 2 is not shown. This browser could not draw it.');

  test('a failure while it is being opened gives everything back', async () => {
    await open('models/box');
    // One of the last things that are made before a model is drawn.
    await page.evaluate(() => {
      window.whole = window.ResizeObserver;
      window.ResizeObserver = class {
        constructor() {
          throw new Error('broken on purpose');
        }
      };
    });
    await look().click();
    await undrawn().waitFor();
    await nothingIsLeft();
    await page.evaluate(() => (window.ResizeObserver = window.whole));
    await button(drawer(), 'Try again').click();
    await contents().waitFor();
    assert.equal(await openContexts(), 1);
  });

  test('a failure while it is drawn gives everything back', async () => {
    await open('models/box');
    await look().click();
    await contents().waitFor();
    await settled();
    await page.evaluate(() => {
      WebGL2RenderingContext.prototype.drawElements = () => {
        throw new Error('broken on purpose');
      };
    });
    await page.keyboard.press('ArrowRight');
    await undrawn().waitFor();
    await nothingIsLeft();
  });

  test('two clicks at once, and one version right after the other, leave one model', async () => {
    await open('models/box');
    await look().evaluate((el) => {
      el.click();
      el.click();
    });
    await contents().waitFor();
    await settled();
    assert.equal(await openContexts(), 1);
    assert.equal(await page.locator('canvas').count(), 1);
    await lookAt(2).evaluate((el) => el.click());
    await lookAt(1).evaluate((el) => el.click());
    await stage(1).locator('canvas').waitFor();
    await settled();
    assert.equal(await openContexts(), 1);
    assert.equal(await page.locator('canvas').count(), 1);
    await button(versions(), 'Close the model').click();
    await nothingIsLeft();
  });

  test('on a narrow phone nothing is wider than the screen', async () => {
    await page.setViewportSize({ width: 320, height: 640 });
    await open('models/box');
    await look().click();
    await contents().waitFor();
    await settled();
    const body = drawer().locator('[data-slot="drawer-body"]');
    const [content, seen] = await body.evaluate((el) => [el.scrollWidth, el.clientWidth]);
    assert.equal(content, seen);
    await shot('model-320');
  });

  test('a browser without WebGL', async () => {
    await page.evaluate(() => (HTMLCanvasElement.prototype.getContext = () => null));
    await open('models/box');
    await look().click();
    await drawer()
      .getByText(/This browser draws nothing in 3D here/)
      .waitFor();
  });

  test('one that is too large to be looked at offers no look, and nothing is asked', async () => {
    await page.route(/\/api\/rpc\/media\.get/, async (route) => {
      // Sent from here it lacks the browser's Sec-Fetch-Site, which the dashboard's listener asks for.
      const response = await route.fetch({ headers: { ...route.request().headers(), origin: admin.origin } });
      const body = (await response.text()).replaceAll(/"bytes":\d+/g, '"bytes":50000001');
      await route.fulfill({ response, body });
    });
    await open('models/box');
    assert.equal(await drawer().getByText('Models up to 50 MB are shown here.').count(), 3);
    assert.equal(
      await drawer()
        .getByRole('button', { name: /^Look at the model/ })
        .count(),
      0,
    );
    assert.deepEqual(requests.filter(isOfModel), []);
  });
});
