#!/usr/bin/env node
// READ-ONLY capture of a Drupal demo stand for the local performance
// baseline (tools/perf/drupal-baseline.mjs): published articles in each
// language (title, URL alias, body, created), their lead image media (alt
// text per language) and the image file bytes. Anonymous GET requests only;
// nothing is written to the stand, no credential is used or stored.
//
//   node tools/perf/capture-umami.mjs --out <dir> [--base http://127.0.0.1:8888] [--langs en,es]
//
// Writes <dir>/capture.json and <dir>/files/<n>.<ext>. The capture holds the
// stand's demo content: keep it outside the repository (it is input data for
// a local fake, not a fixture to commit).
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { out: { type: 'string' }, base: { type: 'string', default: 'http://127.0.0.1:8888' }, langs: { type: 'string', default: 'en,es' } } });
if (!values.out) {
  console.error('usage: capture-umami.mjs --out <dir> [--base <url>] [--langs en,es]');
  process.exit(2);
}
const base = values.base.replace(/\/+$/, '');
const langs = values.langs.split(',');
const INCLUDE = 'field_media_image,field_media_image.field_media_image';
let requests = 0;

async function get(url, as = 'json') {
  requests += 1;
  const response = await fetch(url, { headers: { accept: as === 'json' ? 'application/vnd.api+json' : '*/*' }, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`GET ${new URL(url).pathname} → ${response.status}`);
  return as === 'json' ? response.json() : Buffer.from(await response.arrayBuffer());
}

const articles = new Map(); // uuid → { created, translations, media }
const media = new Map(); // uuid → { translations: { lang: { file, alt, name } } }
const files = new Map(); // uuid → { filename, mime, url }
for (const [index, lang] of langs.entries()) {
  const prefix = index === 0 ? '' : `/${lang}`;
  for (let offset = 0; ; ) {
    const query = new URLSearchParams({ 'filter[status]': '1', include: INCLUDE, sort: 'drupal_internal__nid', 'page[offset]': String(offset), 'page[limit]': '50' });
    const doc = await get(`${base}${prefix}/jsonapi/node/article?${query}`);
    for (const inc of doc.included ?? []) {
      if (inc.type === 'file--file') files.set(inc.id, { filename: inc.attributes.filename, mime: inc.attributes.filemime, url: inc.attributes.uri.url });
      if (inc.type === 'media--image') {
        const rel = inc.relationships.field_media_image?.data;
        const record = media.get(inc.id) ?? { translations: {} };
        if (rel && inc.attributes.langcode === lang) record.translations[lang] = { file: rel.id, alt: rel.meta?.alt ?? '', name: inc.attributes.name };
        media.set(inc.id, record);
      }
    }
    for (const node of doc.data) {
      const a = node.attributes;
      if (a.langcode !== lang) continue; // answered in another language: no translation
      const record = articles.get(node.id) ?? { nid: a.drupal_internal__nid, created: a.created, translations: {}, media: node.relationships.field_media_image?.data?.id ?? null };
      record.translations[lang] = { title: a.title, alias: a.path?.alias ?? null, body: a.field_body?.value ?? '', format: a.field_body?.format ?? 'basic_html', status: a.status };
      articles.set(node.id, record);
    }
    if (!doc.links?.next) break;
    offset += doc.data.length;
  }
}

const out = path.resolve(values.out);
await mkdir(path.join(out, 'files'), { recursive: true });
const capturedFiles = [];
let n = 0;
for (const [id, file] of files) {
  const bytes = await get(`${base}${file.url}`, 'bytes');
  const name = `${(n += 1)}${path.extname(file.filename) || '.bin'}`;
  await writeFile(path.join(out, 'files', name), bytes);
  capturedFiles.push({ id, filename: file.filename, mime: file.mime, file: `files/${name}`, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
}
const capture = {
  schema: 'umami-capture/1',
  capturedAt: new Date().toISOString(),
  languages: langs,
  articles: [...articles.entries()].sort(([, a], [, b]) => a.nid - b.nid).map(([id, a]) => ({ id, ...a })),
  media: [...media.entries()].map(([id, m]) => ({ id, ...m })),
  files: capturedFiles,
};
await writeFile(path.join(out, 'capture.json'), `${JSON.stringify(capture, null, 2)}\n`);
const perLang = Object.fromEntries(langs.map((l) => [l, capture.articles.filter((a) => a.translations[l]).length]));
console.log(`captured ${capture.articles.length} articles (${JSON.stringify(perLang)}), ${capture.media.length} media, ${capturedFiles.length} files (${capturedFiles.reduce((s, f) => s + f.bytes, 0)} bytes) with ${requests} anonymous GET requests`);
