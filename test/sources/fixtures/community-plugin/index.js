// A minimal community content-source plugin (conformance fixture).
// It is installed by the tests as a real package under node_modules and
// registered through foliwake.plugins.json; the engine has no branch for it.
// It imports nothing from the engine but the public helper entry point
// `foliwake/plugin-helpers` (package exports), and only types would come from
// `foliwake/plugin-api`.
//
// Upstream: a JSON file `{ revision, token, items: [{ nativeId, path, title,
// body, image?: { name, file, alt } }] }`; media files sit next to it. Item
// options for the identity tests: `document` (the document path, default the
// slugged native ID + `.md`), `listPath` (reported as ItemDescriptor.path),
// `noId` (no front-matter `id` line), `writtenId` (an `id` other than the page
// ID); without `path`, the front matter writes none. The
// scan pins the file's revision (immutable-revision); native IDs such as
// "doc:intro" are not page IDs, so the engine allocates page IDs for them.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { isValidPageId } from 'foliwake/plugin-helpers';

export const descriptor = {
  id: 'fixture-pages',
  displayName: 'Fixture pages',
  packageVersion: 'ignored: the registry reads package.json',
  apiVersion: 1,
  normalizationVersion: 'fixture-pages/1',
  configSchema: {
    type: 'object',
    title: 'Fixture pages',
    properties: {
      file: { type: 'string', title: 'Pages file', kind: 'server-path' },
      pageSize: { type: 'integer', title: 'Items per listing batch', minimum: 1, maximum: 100 },
    },
    required: ['file'],
  },
  credentialSchema: [{ name: 'token', label: 'Access token', required: true, description: 'Must equal the file\'s token.' }],
  capabilities: { readMode: 'immutable-revision', media: true, originKinds: ['element'], preservesLayout: false },
  help: { summary: 'Test fixture: pages from a JSON file.', links: [], supported: ['title, path, body, one image'], unsupported: ['everything else'] },
};

const slug = (value) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

function diagnostic(source, operation, code, message, nativeId = null) {
  return { code, severity: 'error', operation, source, nativeId, origin: null, message, fix: null, retryable: false };
}

export function createPlugin() {
  return {
    descriptor,
    validateConfig(settings) {
      if (settings.pageSize !== undefined && settings.pageSize > 50) return { ok: false, diagnostics: [{ field: 'pageSize', code: 'FIXTURE_PAGE_SIZE', message: 'pageSize must be at most 50' }] };
      return { ok: true };
    },
    async create(settings, ctx) {
      const scans = new Map();
      const read = async () => JSON.parse(await readFile(settings.file, 'utf8'));
      const pageSize = settings.pageSize ?? 2;
      return {
        async checkConnection() {
          const data = await read();
          if (data.token !== ctx.credentials.token) return { ok: false, target: path.basename(settings.file), revision: null, binding: null, diagnostics: [diagnostic(ctx.sourceId, 'checkConnection', 'SOURCE_UNAUTHORIZED', 'the token was refused')] };
          return { ok: true, target: path.basename(settings.file), revision: data.revision, binding: `pages:${data.collection ?? 'default'}`, diagnostics: [] };
        },
        async beginScan() {
          const data = await read();
          if (data.token !== ctx.credentials.token) throw Object.assign(new Error(`unauthorized with token ${ctx.credentials.token}`), { code: 'SOURCE_UNAUTHORIZED' });
          ctx.logger.info(`scanning with token ${ctx.credentials.token}`);
          const scanId = `scan-${scans.size + 1}`;
          scans.set(scanId, data); // pinned: later reads use this revision
          // The upstream identity: which collection this file stands for (a revision is not an identity).
          return { scanId, consistency: 'immutable-revision', revision: data.revision, binding: `pages:${data.collection ?? 'default'}` };
        },
        async listItems(scanId, cursor) {
          const data = scans.get(scanId);
          const start = cursor === null ? 0 : Number(cursor);
          const items = data.items.slice(start, start + pageSize).map((item) => ({
            nativeId: item.nativeId,
            revision: data.revision,
            title: item.title,
            ...(item.listPath ? { path: item.listPath } : {}),
          }));
          const end = start + items.length;
          return end >= data.items.length ? { items, next: null, complete: true } : { items, next: String(end), complete: false };
        },
        async readPage(request) {
          const data = scans.get(request.scanId);
          const item = data.items.find((i) => i.nativeId === request.nativeId);
          if (!item) return { kind: 'missing', nativeId: request.nativeId, diagnostic: diagnostic(ctx.sourceId, 'readPage', 'SOURCE_ITEM_MISSING', 'gone', request.nativeId) };
          if (item.fail) return { kind: 'error', nativeId: request.nativeId, diagnostic: diagnostic(ctx.sourceId, 'readPage', 'SOURCE_UNAVAILABLE', `upstream refused ${request.nativeId} for token ${ctx.credentials.token}`, request.nativeId), retryable: true, retryAfterMs: 1000 };
          if (!isValidPageId(request.pageId)) throw new Error('the engine sent an invalid page id');
          const id = item.noId ? '# no id' : `id: ${item.writtenId ?? request.pageId}`;
          const pagePath = item.path === undefined ? '# no path' : `path: ${item.path}`;
          const lines = ['---', id, pagePath, `title: ${item.title}`, '---', '', `# ${item.title}`, '', item.leakToken ? `${item.body} ${ctx.credentials.token}` : item.body, ''];
          if (item.image) lines.push(`![${item.image.alt ?? item.title}](${item.image.name})`, '');
          return {
            kind: 'ready',
            nativeId: request.nativeId,
            pageId: request.pageId,
            revision: data.revision,
            normalizationVersion: descriptor.normalizationVersion,
            fetchedAt: new Date().toISOString(),
            document: item.document ?? `${slug(item.nativeId)}.md`,
            markdown: new TextEncoder().encode(lines.join('\n')),
            locations: { kind: 'ranges', ranges: [{ fromLine: 7, toLine: 9, origin: { kind: 'element', document: item.nativeId, tab: null, element: 'body', field: null } }] },
            media: item.image ? [{ name: item.image.name, handle: item.image.file, origin: { kind: 'element', document: item.nativeId, tab: null, element: 'image', field: null }, ...(item.image.fingerprintLeaksToken ? { fingerprint: `fp-${ctx.credentials.token}` } : {}) }] : [],
            diagnostics: [],
          };
        },
        async readMedia(request) {
          const data = scans.get(request.scanId);
          try {
            const bytes = await readFile(path.join(path.dirname(settings.file), path.basename(request.handle)));
            return { kind: 'ready', bytes, mediaType: 'image/jpeg', revision: data.revision };
          } catch {
            return { kind: 'error', diagnostic: diagnostic(ctx.sourceId, 'readMedia', 'SOURCE_ITEM_MISSING', `media ${request.handle} is missing`, request.nativeId), retryable: false, retryAfterMs: null };
          }
        },
        async close() {
          scans.clear();
        },
      };
    },
  };
}
