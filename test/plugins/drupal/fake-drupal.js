// An in-memory Drupal JSON:API emulator for the drupal connector tests
// (TEST-ONLY). It answers the requests the connector makes, in the shapes
// Drupal 11 core JSON:API produces (checked against the Ultra stand):
//
//   GET {base}/{prefix}/jsonapi/node/article?filter[status]=1&include=…&sort=…&page[offset]=…&page[limit]=…
//   GET {base}/{prefix}/jsonapi/node/article/{uuid}?include=…
//   GET {base}/{prefix}/jsonapi/media/image/{uuid}[?include=field_media_image]
//   GET {base}/{prefix}/jsonapi/file/file/{uuid}
//   GET {base}/sites/default/files/{name}
//
// A node without a translation in the requested language is answered in its
// default language (as Drupal does). It is used as `op.fetch` (and as the
// conformance kit's Fixtures.fetch seam); every request is logged.
import { createHash } from 'node:crypto';

let counter = 0;
const uuid = (label) => {
  const hex = createHash('sha256').update(`${label}:${(counter += 1)}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
const iso = (seconds) => new Date(seconds * 1000).toISOString().replace('.000Z', '+00:00');

export class FakeDrupal {
  constructor({ base = 'http://drupal.test', languages = [{ langcode: 'en', prefix: 'en' }, { langcode: 'es', prefix: 'es' }], auth = null } = {}) {
    this.base = base;
    this.languages = languages;
    this.defaultLangcode = languages[0].langcode;
    this.auth = auth; // null (anonymous) or the expected Authorization header value
    this.nodes = new Map();
    this.media = new Map();
    this.files = new Map();
    this.requests = [];
    this.clock = 1_760_000_000;
    this.nid = 10;
    this.fid = 30;
    this.mid = 10;
    this.vid = 40;
    this.fault = null; // (url) => Response | null
    this.down = false;
  }

  tick() {
    this.clock += 60;
    return iso(this.clock);
  }

  addFile({ filename = 'photo.jpg', mime = 'image/jpeg', bytes }) {
    const id = uuid('file');
    this.fid += 1;
    this.files.set(id, { id, fid: this.fid, filename, mime, bytes: Buffer.from(bytes), changed: this.tick(), url: `/sites/default/files/${this.fid}-${filename}` });
    return id;
  }

  /** translations: { en: { file, alt }, es: { file, alt } } */
  addMedia(translations) {
    const id = uuid('media');
    this.mid += 1;
    const record = { id, mid: this.mid, vid: this.mid, translations: {} };
    for (const [lang, t] of Object.entries(translations)) record.translations[lang] = { file: t.file, alt: t.alt ?? '', name: t.name ?? 'Image', changed: this.tick() };
    this.media.set(id, record);
    return id;
  }

  /** translations: { en: { title, alias, body, format, status } } (the first is the default language). */
  addArticle({ translations, media = null, created }) {
    const id = uuid('node');
    this.nid += 1;
    this.vid += 2;
    const record = { id, nid: this.nid, vid: this.vid, created: created ? iso(created) : this.tick(), media, translations: {} };
    for (const [lang, t] of Object.entries(translations)) {
      record.translations[lang] = { title: t.title, alias: t.alias ?? null, body: t.body ?? '', format: t.format ?? 'basic_html', status: t.status ?? true, changed: this.tick() };
    }
    this.nodes.set(id, record);
    return id;
  }

  /** Changes a translation (a new node revision; `changed` of that translation moves). */
  editArticle(id, lang, patch) {
    const node = this.nodes.get(id);
    Object.assign(node.translations[lang], patch, { changed: this.tick() });
    node.vid += 1;
  }

  /** Changes a media translation (a new media revision). */
  editMedia(id, lang, patch) {
    const media = this.media.get(id);
    Object.assign(media.translations[lang], patch, { changed: this.tick() });
    media.vid += 1;
  }

  /** Replaces a file's bytes with a new entity save (`changed` moves). */
  editFile(id, patch) {
    const file = this.files.get(id);
    Object.assign(file, patch, { changed: this.tick() });
    if (patch.bytes) file.bytes = Buffer.from(patch.bytes);
  }

  // ---------------------------------------------------------------- JSON:API resources

  fileResource(file) {
    return {
      type: 'file--file',
      id: file.id,
      attributes: { drupal_internal__fid: file.fid, langcode: this.defaultLangcode, filename: file.filename, uri: { value: `public://${file.filename}`, url: file.url }, filemime: file.mime, filesize: file.bytes.length, status: true, created: file.changed, changed: file.changed },
      relationships: {},
    };
  }

  mediaResource(media, lang) {
    const t = media.translations[lang] ?? media.translations[this.defaultLangcode] ?? Object.values(media.translations)[0];
    const actual = media.translations[lang] ? lang : this.defaultLangcode;
    const file = this.files.get(t.file);
    return {
      type: 'media--image',
      id: media.id,
      attributes: { drupal_internal__mid: media.mid, drupal_internal__vid: media.vid, langcode: actual, status: true, name: t.name, created: t.changed, changed: t.changed, default_langcode: actual === this.defaultLangcode },
      relationships: { field_media_image: { data: file ? { type: 'file--file', id: file.id, meta: { alt: t.alt, title: null, width: 4, height: 4, drupal_internal__target_id: file.fid } } : null } },
    };
  }

  nodeResource(node, lang) {
    const actual = node.translations[lang] ? lang : Object.keys(node.translations)[0];
    const t = node.translations[actual];
    return {
      type: 'node--article',
      id: node.id,
      attributes: {
        drupal_internal__nid: node.nid,
        drupal_internal__vid: node.vid,
        langcode: actual,
        status: t.status,
        title: t.title,
        created: node.created,
        changed: t.changed,
        default_langcode: actual === Object.keys(node.translations)[0],
        path: { alias: t.alias, pid: null, langcode: actual },
        field_body: t.body === null ? null : { value: t.body, format: t.format, processed: '(rendered)' },
      },
      relationships: { field_media_image: { data: node.media ? { type: 'media--image', id: node.media, meta: { drupal_internal__target_id: this.media.get(node.media)?.mid ?? 0 } } : null } },
    };
  }

  includedFor(nodes, lang, include) {
    if (!include) return [];
    const out = new Map();
    for (const node of nodes) {
      if (!node.media) continue;
      const media = this.media.get(node.media);
      if (!media) continue;
      out.set(`m:${media.id}`, this.mediaResource(media, lang));
      if (include.includes('field_media_image.field_media_image')) {
        const t = media.translations[lang] ?? media.translations[this.defaultLangcode];
        const file = this.files.get(t?.file);
        if (file) out.set(`f:${file.id}`, this.fileResource(file));
      }
    }
    return [...out.values()];
  }

  // ---------------------------------------------------------------- fetch

  json(status, body, headers = {}) {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/vnd.api+json', ...headers } });
  }

  notFound() {
    return this.json(404, { errors: [{ status: '404', title: 'Not Found' }] });
  }

  fetch = async (rawUrl, init = {}) => {
    const url = new URL(rawUrl);
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    this.requests.push({ url: rawUrl, path: url.pathname, method: init.method ?? 'GET', authorization: headers.authorization ?? null });
    if (this.down) throw Object.assign(new Error(`fetch failed: ${url.protocol}//${url.host} (request error)`));
    const injected = this.fault?.(url, headers);
    if (injected) return injected;
    if (!rawUrl.startsWith(this.base)) return this.notFound();
    if (this.auth !== null && headers.authorization !== this.auth) return this.json(headers.authorization ? 403 : 401, { errors: [{ status: '401', title: 'Unauthorized' }] });
    const path = url.pathname.slice(new URL(this.base).pathname.replace(/\/$/, '').length);
    const file = [...this.files.values()].find((f) => f.url === path);
    if (file) return file.bytesGone ? this.notFound() : new Response(file.bytes, { status: 200, headers: { 'content-type': file.mime } });
    const m = /^\/(?:([a-z-]+)\/)?jsonapi\/(node\/article|media\/image|file\/file)(?:\/([0-9a-f-]{36}))?$/.exec(path);
    if (!m) return this.notFound();
    const lang = this.languages.find((l) => l.prefix === (m[1] ?? ''))?.langcode;
    if (!lang) return this.notFound();
    const include = url.searchParams.get('include') ?? '';
    if (m[2] === 'file/file') {
      const f = this.files.get(m[3]);
      return f ? this.json(200, { data: this.fileResource(f) }) : this.notFound();
    }
    if (m[2] === 'media/image') {
      const media = this.media.get(m[3]);
      if (!media) return this.notFound();
      const resource = this.mediaResource(media, lang);
      const t = media.translations[lang] ?? media.translations[this.defaultLangcode];
      const f = this.files.get(t?.file);
      return this.json(200, { data: resource, ...(include.includes('field_media_image') && f ? { included: [this.fileResource(f)] } : {}) });
    }
    if (m[3]) {
      const node = this.nodes.get(m[3]);
      if (!node) return this.notFound();
      return this.json(200, { data: this.nodeResource(node, lang), included: this.includedFor([node], lang, include) });
    }
    // The collection: published (in the answered translation), sorted by nid, paged.
    const offset = Number(url.searchParams.get('page[offset]') ?? 0);
    const limit = Math.min(50, Number(url.searchParams.get('page[limit]') ?? 50));
    const all = [...this.nodes.values()].sort((a, b) => a.nid - b.nid).filter((n) => url.searchParams.get('filter[status]') !== '1' || this.nodeResource(n, lang).attributes.status);
    const page = all.slice(offset, offset + limit);
    const links = { self: { href: rawUrl } };
    if (offset + limit < all.length) links.next = { href: `${this.base}/next?page[offset]=${offset + limit}` };
    return this.json(200, { data: page.map((n) => this.nodeResource(n, lang)), included: this.includedFor(page, lang, include), links });
  };

  /** Requests since mark (an index from `mark()`). */
  mark() {
    return this.requests.length;
  }

  since(mark) {
    return this.requests.slice(mark);
  }
}

/**
 * Serves a FakeDrupal over real HTTP on 127.0.0.1 (so the engine's approved
 * fetch, address policy and host ledger are exercised). `make(base)` builds
 * the emulator for the server's origin. Returns { drupal, base, close }.
 */
export async function serveFakeDrupal(make) {
  const http = await import('node:http');
  let drupal = null;
  const server = http.createServer(async (req, res) => {
    try {
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
      const response = await drupal.fetch(`${drupal.base}${req.url}`, { method: req.method, headers });
      const body = Buffer.from(await response.arrayBuffer());
      const out = {};
      response.headers.forEach((value, key) => {
        out[key] = value;
      });
      res.writeHead(response.status, { ...out, 'content-length': String(body.length) });
      res.end(body);
    } catch {
      res.destroy();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  drupal = make(base);
  return { drupal, base, close: () => new Promise((resolve) => server.close(resolve)) };
}
