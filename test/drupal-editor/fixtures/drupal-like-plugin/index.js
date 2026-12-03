// A test connector shaped like plugins/drupal (Drupal editor integration tests).
// Same identities and output conventions as the real connector:
//   native IDs "<uuid>:<lang>" and "list:<lang>"; item revision
//   "n<vid>.<changed>-…"; documents "<lang>/node-<nid>.md" and "<lang>/list.md";
//   media names "../media/<file uuid>.<ext>"; body links to other articles as
//   their page paths; the list page as "## [title](path)", lead image, summary.
// Upstream is a JSON file read AT EVERY CALL (observed-current), so a test can
// make the sync see other content than the freshness endpoint reports:
//   { token, list: true, articles: [{ uuid, nid, vid, alias, title, body,
//     linkTo?: uuid, image?: { file: uuid, bytes: "<name of a file next to it>", alt },
//     changed?: number, format?: string, embeds?: [{ file, bytes, alt }] }], noObserved?: true }
// Every ready page carries `observed` (raw-value hashes, as plugins/drupal records them)
// unless `noObserved` is set (a connector that records none).
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const descriptor = {
  id: 'drupal-like',
  displayName: 'Drupal-like test connector',
  packageVersion: 'ignored: the registry reads package.json',
  apiVersion: 1,
  normalizationVersion: 'drupal-like/1',
  configSchema: {
    type: 'object',
    title: 'Drupal-like',
    properties: { file: { type: 'string', title: 'State file', kind: 'server-path' } },
    required: ['file'],
  },
  credentialSchema: [{ name: 'token', label: 'Access token', required: true, description: 'Must equal the file token.' }],
  capabilities: { readMode: 'observed-current', media: true, originKinds: ['element'], preservesLayout: false },
  help: { summary: 'Test connector shaped like the Drupal connector.', links: [], supported: ['articles, list'], unsupported: ['everything else'] },
};

const diag = (source, operation, code, message, nativeId = null) => ({ code, severity: 'error', operation, source, nativeId, origin: null, message, fix: null, retryable: false });
const pathOf = (a) => a.alias ?? `/node/${a.nid}`;
const revisionOf = (a) => `n${a.vid}.0-${a.image ? `f${a.image.file}` : 'noimage'}`;
// `observed` as plugins/drupal records it (contract §3 v2): raw-value hashes of what this read consumed.
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const mediaFingerprint = (media) => sha([...new Set(media.map((m) => `${m.file_uuid} ${m.alt_raw === null ? '-' : sha(m.alt_raw)}`))].sort().join('\n'));
const rawOf = (a) => ({ changed: String(a.changed ?? 0), title_sha256: sha(a.title), body_sha256: sha(a.body), body_format: a.format ?? 'basic_html' });
const imagesOf = (a) => [...(a.image ? [{ role: 'lead', ...a.image }] : []), ...(a.embeds ?? []).map((e) => ({ role: 'embedded', ...e }))];
const articleObserved = (a) => {
  const files = [];
  for (const i of imagesOf(a)) if (!files.some((f) => f[2] === `../media/${i.file}.jpg`)) files.push([i.role, i.file, `../media/${i.file}.jpg`]);
  return { v: '2', ...rawOf(a), media: mediaFingerprint(imagesOf(a).map((i) => ({ file_uuid: i.file, alt_raw: i.alt }))), files: JSON.stringify(files) };
};
const listObserved = (members) => ({
  v: '2',
  members: sha(JSON.stringify(members.map((a) => { const r = rawOf(a); return [a.uuid, r.changed, r.title_sha256, r.body_sha256, r.body_format, a.image ? a.image.file : null, a.image ? sha(a.image.alt) : null]; }))),
});

export function createPlugin() {
  return {
    descriptor,
    validateConfig() {
      return { ok: true };
    },
    async create(settings, ctx) {
      const read = async () => JSON.parse(await readFile(settings.file, 'utf8'));
      const at = (doc) => ({ kind: 'ranges', ranges: [{ fromLine: 1, toLine: 1, origin: { kind: 'element', document: doc, tab: null, element: 'body', field: null } }] });
      return {
        async checkConnection() {
          return { ok: true, target: 'drupal-like', revision: null, binding: 'drupal-like:test', diagnostics: [] };
        },
        async beginScan() {
          const data = await read();
          if (data.token !== ctx.credentials.token) throw Object.assign(new Error('unauthorized'), { code: 'SOURCE_UNAUTHORIZED' });
          return { scanId: 'scan', consistency: 'observed-current', revision: null, binding: 'drupal-like:test' };
        },
        async listItems() {
          const data = await read();
          const items = data.articles.map((a) => ({ nativeId: `${a.uuid}:en`, revision: revisionOf(a), title: a.title }));
          // `listRevision: true` (W5 reproductions): a list revision like plugins/drupal's — over each member's
          // revision, alias and title (NOT its body/summary), so an unchanged-looking list can be retained.
          const listRev = data.listRevision ? `list.${createHash('sha256').update(JSON.stringify([...data.articles].sort((x, y) => y.nid - x.nid).map((a) => [a.uuid, revisionOf(a), a.alias, a.title]))).digest('hex').slice(0, 16)}` : null;
          if (data.list && data.articles.length) items.push({ nativeId: 'list:en', revision: listRev, title: 'Articles' });
          return { items, next: null, complete: true };
        },
        async readPage(request) {
          const data = await read();
          const fm = (p, title) => ['---', `id: ${request.pageId}`, `path: ${p}`, `title: ${JSON.stringify(title)}`, 'lang: en', '---', ''];
          if (request.nativeId === 'list:en') {
            const lines = [...fm('/articles', 'Articles'), '# Articles', ''];
            const media = [];
            const members = [...data.articles].sort((x, y) => y.nid - x.nid);
            for (const a of members) {
              lines.push(`## [${a.title}](${pathOf(a)})`, '');
              if (a.image) {
                lines.push(`![${a.image.alt}](../media/${a.image.file}.jpg)`, '');
                if (!media.some((m) => m.name === `../media/${a.image.file}.jpg`)) media.push({ name: `../media/${a.image.file}.jpg`, handle: a.image.bytes, origin: null });
              }
              lines.push(a.body.split('\n')[0], '');
            }
            const listRev = data.listRevision ? `list.${createHash('sha256').update(JSON.stringify(members.map((a) => [a.uuid, revisionOf(a), a.alias, a.title]))).digest('hex').slice(0, 16)}` : null;
            return { kind: 'ready', nativeId: request.nativeId, pageId: request.pageId, revision: listRev, normalizationVersion: descriptor.normalizationVersion, fetchedAt: new Date().toISOString(), document: 'en/list.md', markdown: new TextEncoder().encode(lines.join('\n')), locations: at('list'), media, diagnostics: [], ...(data.noObserved ? {} : { observed: listObserved(members) }) };
          }
          const a = data.articles.find((x) => `${x.uuid}:en` === request.nativeId);
          if (!a) return { kind: 'missing', nativeId: request.nativeId, diagnostic: diag(ctx.sourceId, 'readPage', 'SOURCE_ITEM_MISSING', 'gone', request.nativeId) };
          const lines = [...fm(pathOf(a), a.title), `# ${a.title}`, ''];
          const media = [];
          if (a.image) {
            lines.push(`![${a.image.alt}](../media/${a.image.file}.jpg)`, '');
            media.push({ name: `../media/${a.image.file}.jpg`, handle: a.image.bytes, origin: null });
          }
          lines.push(a.body, '');
          for (const e of a.embeds ?? []) {
            lines.push(`![${e.alt}](../media/${e.file}.jpg)`, '');
            if (!media.some((m) => m.name === `../media/${e.file}.jpg`)) media.push({ name: `../media/${e.file}.jpg`, handle: e.bytes, origin: null });
          }
          if (a.linkTo) {
            const target = data.articles.find((x) => x.uuid === a.linkTo);
            if (target) lines.push(`See [${target.title}](${pathOf(target)}).`, '');
          }
          return { kind: 'ready', nativeId: request.nativeId, pageId: request.pageId, revision: revisionOf(a), normalizationVersion: descriptor.normalizationVersion, fetchedAt: new Date().toISOString(), document: `en/node-${a.nid}.md`, markdown: new TextEncoder().encode(lines.join('\n')), locations: at(`node/${a.nid}`), media, diagnostics: [], ...(data.noObserved ? {} : { observed: articleObserved(a) }) };
        },
        async readMedia(request) {
          try {
            const bytes = await readFile(path.join(path.dirname(settings.file), path.basename(request.handle)));
            return { kind: 'ready', bytes, mediaType: 'image/jpeg', revision: null };
          } catch {
            return { kind: 'error', diagnostic: diag(ctx.sourceId, 'readMedia', 'SOURCE_ITEM_MISSING', 'media missing', request.nativeId), retryable: false, retryAfterMs: null };
          }
        },
        async close() {},
      };
    },
  };
}
