// `readFields(root)` of an engine's block kit for every block root of compiled HTML, in Google Chrome: the kit
// reads the DOM a browser builds, so a browser builds it. Bodies are parsed into inert templates: nothing loads
// and no script runs; only the kit module itself is imported.
import { chromium } from 'playwright-core';

/** The shapes readBatch counts (its keys, in this order). */
export const SHAPES = Object.freeze([
  'task list (choices)',
  'answer quote (itemQuote)',
  'paragraph of one data link',
  'repeated-field wrapper',
  'image inside text',
  'heading anchor in a field',
]);

/** Pages per round trip to the browser. */
const BATCH = 50;

async function importKit(page, kitSource) {
  await page.evaluate(async (source) => {
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    window.__fieldsKit = await import(url);
  }, kitSource);
}

/**
 * Runs in the page: the fields of every `[data-component]` root of each body, in document order, and the
 * shapes of block HTML that container-blocks §6.1 asks the run to be seen to cover, counted per body.
 */
function readBatch(entries) {
  const inBlock = ':is([data-component] *)';
  const onlyDataLink = (p) => {
    const nodes = [...p.childNodes].filter((node) => node.nodeType !== 3 || node.textContent.trim() !== '');
    return nodes.length === 1 && nodes[0].matches?.('a[data-file]');
  };
  const textWithImage = (p) => p.querySelector('img') !== null && p.textContent.trim() !== '';
  const blockParagraphs = (doc) => [...doc.querySelectorAll(`p${inBlock}`)];
  const shapes = {
    'task list (choices)': (doc) => doc.querySelectorAll(`ul[data-select]${inBlock}`).length,
    'answer quote (itemQuote)': (doc) => doc.querySelectorAll(`ul[data-select] > li > [data-field]${inBlock}`).length,
    'paragraph of one data link': (doc) => blockParagraphs(doc).filter(onlyDataLink).length,
    'repeated-field wrapper': (doc) => doc.querySelectorAll('[data-component] > div[data-field]').length,
    'image inside text': (doc) => blockParagraphs(doc).filter(textWithImage).length,
    'heading anchor in a field': (doc) => doc.querySelectorAll(`:is(h2,h3,h4,h5,h6)[data-field][id]${inBlock}`).length,
  };
  // A root the kit cannot read stops the run: two engines failing alike prove nothing about their fields.
  const rootFields = (key) => (root, index) => {
    const component = root.getAttribute('data-component');
    try {
      return { component, fields: window.__fieldsKit.readFields(root) };
    } catch (error) {
      throw new Error(`readFields failed on ${key}, block root ${index} (${component}): ${error?.message ?? error}`);
    }
  };
  return entries.map(([key, html]) => {
    const template = document.createElement('template');
    template.innerHTML = html;
    const seen = Object.fromEntries(Object.entries(shapes).map(([name, count]) => [name, count(template.content)]));
    return [key, [...template.content.querySelectorAll('[data-component]')].map(rootFields(key)), seen];
  });
}

function addSeen(total, seen) {
  for (const [name, count] of Object.entries(seen)) total[name] = (total[name] ?? 0) + count;
}

async function readAll(page, entries) {
  const fields = {};
  const seen = {};
  for (let start = 0; start < entries.length; start += BATCH) {
    const batch = await page.evaluate(readBatch, entries.slice(start, start + BATCH));
    for (const [key, roots, shapes] of batch) {
      if (roots.length > 0) fields[key] = roots;
      addSeen(seen, shapes);
    }
  }
  return { fields, seen };
}

/**
 * Runs `run({ wsEndpoint, pid })` with a headless browser this process starts, and closes the browser when it
 * ends, however it ends. The harness's parent process owns the browser: a collector it stops at any moment,
 * also while connecting, leaves no browser behind.
 */
export async function withBrowserServer(run) {
  const channel = process.env.FOLIWAKE_TEST_BROWSER_CHANNEL ?? 'chrome';
  const server = await chromium.launchServer({ channel, headless: true });
  try {
    return await run({ wsEndpoint: server.wsEndpoint(), pid: server.process().pid });
  } finally {
    await server.close();
  }
}

/**
 * A reader over the browser at `wsEndpoint` with `kitSource` loaded. `read(entries)` takes [key, html] pairs and
 * returns `{ fields, seen }`: the block roots' fields by key (keys without block roots are left out) and the
 * count of each covered shape over all entries. Close it when done (this disconnects; the browser's owner
 * closes the browser).
 */
export async function openFieldReader(kitSource, wsEndpoint) {
  const browser = await chromium.connect(wsEndpoint);
  try {
    const page = await (await browser.newContext()).newPage();
    await page.setContent('<!doctype html><title>fields</title>');
    await importKit(page, kitSource);
    return { read: (entries) => readAll(page, entries), close: () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

/** The HTML of a compiled site the kit reads: every page body and every block example. */
export function htmlEntries(site) {
  const entries = [];
  for (const [source, page] of Object.entries(site.pages)) if (page.body !== null) entries.push([source, page.body]);
  for (const block of site.examples) {
    for (const example of block.examples) {
      if (example.html !== null) entries.push([`example:${block.name}#${example.id}`, example.html]);
    }
  }
  return entries;
}
