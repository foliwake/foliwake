// A Drupal-like site for the W5 scoped-update tests and benchmark (TEST-ONLY):
// `count` articles with an en and an es translation, each with its own lead
// image (one media item, one file shared by both translations), and every
// fifth article linking to the previous one (`/node/<nid>`). Request log
// classification separates discovery (the article collection) from payload
// (single articles, media/file entities, file bytes).
import { makePng } from './helpers.js';

export function scopedSite(drupal, { count = 6, imageSide = 16 } = {}) {
  const articles = [];
  for (let i = 0; i < count; i += 1) {
    const file = drupal.addFile({ filename: `a${i}.png`, mime: 'image/png', bytes: makePng(imageSide, imageSide, (x, y) => [(x * 7 + i * 13) % 256, (y * 5 + i * 3) % 256, (i * 29) % 256], 0) });
    const media = drupal.addMedia({ en: { file, alt: `Picture ${i}` }, es: { file, alt: `Imagen ${i}` } });
    const previous = articles.at(-1);
    const link = i % 5 === 4 && previous ? ` See <a href="/node/${drupal.nodes.get(previous.id).nid}">the previous one</a>.` : '';
    const id = drupal.addArticle({
      media,
      translations: {
        en: { title: `Article ${i}`, alias: `/articles/a-${i}`, body: `<p>Body of article ${i}.${link}</p>` },
        es: { title: `Artículo ${i}`, alias: `/articles/art-${i}`, body: `<p>Cuerpo del artículo ${i}.</p>` },
      },
    });
    articles.push({ id, media, file, nid: drupal.nodes.get(id).nid });
  }
  return articles;
}

/** The native ID of an article translation. */
export const nativeOf = (id, lang = 'en') => `${id}:${lang}`;

/** discovery: the article collection; page: one article; media: media/file entities and file bytes. */
export function classify(requests) {
  const out = { discovery: 0, page: 0, media: 0, other: 0 };
  for (const r of requests) {
    if (/\/jsonapi\/node\/article$/.test(r.path)) out.discovery += 1;
    else if (/\/jsonapi\/node\/article\/[0-9a-f-]{36}$/.test(r.path)) out.page += 1;
    else if (/\/jsonapi\/(media|file)\//.test(r.path) || r.path.startsWith('/sites/')) out.media += 1;
    else out.other += 1;
  }
  return out;
}
