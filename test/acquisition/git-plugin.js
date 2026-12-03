// A minimal Git connector for the engine tests (test-only; NOT the
// git-markdown connector). It uses only the draft Git acquisition API the way
// the design describes: requestRepository() in create(), op.repository.resolve() in
// checkConnection, pin() + entries() in beginScan, read() for pages and
// media. Every RepositoryFailure is rethrown/returned with its code,
// retryable and retryAfterMs unchanged. Without requestRepository or
// op.repository it fails closed with SOURCE_UNSUPPORTED.
import { frontMatterId, imageReferences, isValidPageId, substituteFrontMatterId } from '../../dist/sources/plugin-helpers.js';

export function gitPlugin({ id = 'git-fixture', hooks = {} } = {}) {
  const descriptor = {
    id,
    displayName: 'Git fixture',
    packageVersion: '1.0.0',
    apiVersion: 1,
    normalizationVersion: `${id}/1`,
    configSchema: {
      type: 'object',
      properties: {
        repository: { type: 'string', title: 'Repository', kind: 'url' },
        branch: { type: 'string', title: 'Branch' },
        subfolder: { type: 'string', title: 'Subfolder' },
        provider: { type: 'string', title: 'Provider', enum: ['auto', 'github', 'gitlab'] },
      },
      required: ['repository', 'branch'],
    },
    credentialSchema: [{ name: 'token', label: 'Token', required: false, description: 'Repository token (optional).' }],
    capabilities: { readMode: 'immutable-revision', media: true, originKinds: ['file'], preservesLayout: true },
    help: { summary: 'Git fixture', links: [], supported: ['Markdown and images'], unsupported: ['LFS', 'submodules'] },
  };
  const unsupported = (message) => Object.assign(new Error(message), { code: 'SOURCE_UNSUPPORTED' });
  const failure = (nativeId, operation, error) => ({
    kind: 'error',
    nativeId,
    diagnostic: { code: error.code ?? 'SOURCE_UNAVAILABLE', severity: 'error', operation, source: 'docs', nativeId, origin: null, message: String(error.message), fix: null, retryable: Boolean(error.retryable) },
    retryable: Boolean(error.retryable),
    retryAfterMs: error.retryAfterMs ?? null,
  });
  return {
    descriptor,
    validateConfig: () => ({ ok: true }),
    async create(settings, ctx) {
      if (typeof ctx.requestRepository !== 'function') throw unsupported('this engine does not provide Git acquisition');
      const subfolder = settings.subfolder ?? '';
      ctx.requestRepository({
        kind: 'git',
        repository: settings.repository,
        ref: { kind: 'branch', name: settings.branch },
        subfolder,
        auth: ctx.credentials.token ? { credential: 'token' } : null,
        provider: settings.provider ?? 'auto',
        include: { extensions: ['.md', '.png', '.jpg'], hidden: false },
      });
      await hooks.afterCreate?.(ctx);
      const binding = `${settings.repository.replace(/\.git$/, '')}#${subfolder}`;
      let pinned = null;
      const repo = (op) => {
        if (!op.repository) throw unsupported('the engine provided no op.repository');
        return op.repository;
      };
      return {
        async checkConnection(op) {
          const { commit } = await repo(op).resolve();
          return { ok: true, target: settings.repository, revision: commit, binding, diagnostics: [] };
        },
        async beginScan(_scope, op) {
          await hooks.beforeScan?.(op, ctx);
          const pin = await repo(op).pin();
          const entries = await repo(op).entries();
          // Native ids are the pages' front-matter ids (stable across renames), mapped to their paths.
          const pages = new Map();
          for (const e of entries) {
            if (e.type !== 'blob' || !e.path.endsWith('.md') || !e.readable) continue;
            const id = frontMatterId(await repo(op).read(e.path, op.limits.maxPageBytes));
            if (id && isValidPageId(id)) pages.set(id, e.path);
          }
          pinned = { pin, entries, pages };
          return { scanId: 'scan', consistency: 'immutable-revision', revision: pin.commit, binding };
        },
        async listItems() {
          return { items: [...pinned.pages.keys()].map((nativeId) => ({ nativeId, revision: pinned.pin.commit })), next: null, complete: true };
        },
        async readPage(request, op) {
          const document = pinned.pages.get(request.nativeId);
          if (!document) return { kind: 'missing', nativeId: request.nativeId, diagnostic: { code: 'SOURCE_ITEM_MISSING', severity: 'error', operation: 'readPage', source: 'docs', nativeId: request.nativeId, origin: null, message: 'no such page', fix: null, retryable: false } };
          let bytes;
          try {
            bytes = await repo(op).read(document, op.limits.maxPageBytes);
          } catch (error) {
            return failure(request.nativeId, 'readPage', error);
          }
          const markdown = substituteFrontMatterId(bytes, request.pageId);
          const media = imageReferences(markdown, document).map((r) => ({ name: r.reference, handle: r.path, origin: null }));
          return { kind: 'ready', nativeId: request.nativeId, pageId: request.pageId, revision: pinned.pin.commit, normalizationVersion: descriptor.normalizationVersion, fetchedAt: new Date(0).toISOString(), document, markdown, locations: { kind: 'identity', file: document }, media, diagnostics: [] };
        },
        async readMedia(request, op) {
          try {
            const bytes = await repo(op).read(request.handle, op.limits.maxMediaBytes);
            return { kind: 'ready', bytes, mediaType: request.handle.endsWith('.png') ? 'image/png' : 'image/jpeg', revision: pinned.pin.commit };
          } catch (error) {
            return failure(request.nativeId, 'readMedia', error);
          }
        },
        async close() {},
      };
    },
  };
}

/** A page with front matter (the engine assigns the id). */
export const page = (id, title, pagePath, body = 'Text.', image = null) => `---\nid: ${id}\npath: ${pagePath}\ntitle: ${title}\n---\n\n# ${title}\n\n${body}\n${image ? `\n![${title}](${image})\n` : ''}`;
