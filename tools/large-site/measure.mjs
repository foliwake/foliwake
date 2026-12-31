#!/usr/bin/env node
// What previewing and publishing one page costs on a site of a given size, in this process and with a store in memory:
//
//   node tools/large-site/measure.mjs --pages 5000            milliseconds
//   node tools/large-site/measure.mjs --pages 5000 --count    what it looked at (work.mjs), which makes it slower
//   node tools/large-site/measure.mjs --pages 5000 --files 2  the releases alone: two pages have a file to read
//   node tools/large-site/measure.mjs --pages 5000 --flat     every page too, with one folder for each language
//
// Build first (`pnpm build`). The first preview of a site copies every page; the rows after it are the usual case.
import { parseArgs } from 'node:util';

import { openStage } from './stage.mjs';

const { values } = parseArgs({
  options: {
    pages: { type: 'string', default: '1000' },
    files: { type: 'string' },
    count: { type: 'boolean', default: false },
    flat: { type: 'boolean', default: false },
  },
});
const pages = countOf('pages');
const files = values.files === undefined ? pages : countOf('files');

function countOf(name) {
  const count = Number(values[name]);
  if (Number.isSafeInteger(count) && count >= 2) return count;
  throw new TypeError(`--${name} is a whole number of at least 2`);
}

function report(name, { ms, work }) {
  const counts = values.count ? `  ${JSON.stringify(work)}` : '';
  console.log(`${name.padEnd(24)}${String(ms).padStart(8)} ms${counts}`);
}

const stage = await openStage({ pages, files, ...(values.flat ? { textsPerFolder: Infinity } : {}) });
const measured = async (name, run) => report(name, await stage.measure(run, { counting: values.count }));
try {
  const [first, page] = stage.site.pages;
  console.log(`${pages} pages, ${files} with a file`);
  await measured('opening the content', () => stage.openContent());
  await stage.edit(first, 2);
  await measured('first preview', () => stage.preview([first.id]));
  await stage.edit(page, 2);
  await measured('preview of one page', () => stage.preview([page.id]));
  await measured('publication of one page', () => stage.publish([page.id]));
  if (values.flat) await measured('preview of every page', () => stage.preview());
} finally {
  await stage.close();
}
