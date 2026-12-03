// A deterministic failing content-source plugin (conformance
// fixture). `settings.mode` picks one failure; every other operation behaves.
// Pages are generated: native IDs n1…n<count>, paths <prefix>/n<i>.
const MODES = ['ok', 'throw-scan', 'endless', 'slow', 'duplicate', 'error-page', 'missing-page', 'media-error', 'invalid-output', 'wrong-id', 'not-owned', 'empty', 'escape-media', 'omit-media', 'leak', 'fetch', 'throw-coded', 'throw-odd-code', 'list-coded'];

export const descriptor = {
  id: 'fixture-failing',
  displayName: 'Deterministic failing fixture',
  packageVersion: '0.0.0',
  apiVersion: 1,
  normalizationVersion: 'fixture-failing/1',
  configSchema: {
    type: 'object',
    title: 'Failing fixture',
    properties: {
      mode: { type: 'string', title: 'Failure mode', enum: MODES },
      count: { type: 'integer', title: 'Pages', minimum: 0, maximum: 1000 },
      prefix: { type: 'string', title: 'Path prefix', pattern: '^/[a-z0-9/-]*$' },
      secretEcho: { type: 'string', title: 'Text the leak mode writes into pages' },
      url: { type: 'string', title: 'URL the fetch mode reads during discovery', kind: 'url' },
    },
    required: ['mode'],
  },
  credentialSchema: [],
  capabilities: { readMode: 'observed-current', media: true, originKinds: ['element'], preservesLayout: false },
  help: { summary: 'Test fixture that fails on purpose.', links: [], supported: [], unsupported: [] },
};

// A 1×1 PNG.
const PNG = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));

const wait = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => {
    clearTimeout(timer);
    reject(new Error('aborted'));
  }, { once: true });
});

export function createPlugin() {
  return {
    descriptor,
    validateConfig: () => ({ ok: true }),
    async create(settings, ctx) {
      const mode = settings.mode;
      const count = settings.count ?? 2;
      const prefix = settings.prefix ?? '/fail';
      const diag = (operation, code, message, nativeId = null) => ({ code, severity: 'error', operation, source: ctx.sourceId, nativeId, origin: null, message, fix: null, retryable: false });
      return {
        async checkConnection() {
          return { ok: mode === 'ok', target: 'fixture', revision: null, binding: null, diagnostics: mode === 'ok' ? [] : [diag('checkConnection', 'SOURCE_UNAVAILABLE', `mode ${mode}`)] };
        },
        async beginScan() {
          if (mode === 'throw-scan') throw new Error('the upstream is down');
          if (mode === 'throw-coded') throw Object.assign(new Error(`token ${settings.secretEcho ?? ''} expired`), { code: 'SOURCE_UNAUTHORIZED' });
          if (mode === 'throw-odd-code') throw Object.assign(new Error('odd'), { code: 'EWHATEVER' });
          return { scanId: 'scan', consistency: 'observed-current', revision: null, binding: null };
        },
        async listItems(scanId, cursor, op) {
          const start = cursor === null ? 0 : Number(cursor);
          if (mode === 'list-coded') throw Object.assign(new Error('slow down'), { code: 'SOURCE_RATE_LIMITED' });
          if (mode === 'slow') await wait(60_000, op.signal);
          if (mode === 'fetch') {
            const response = await op.fetch(settings.url);
            if (!response.ok) throw new Error(`upstream answered ${response.status}`);
          }
          if (mode === 'endless') return { items: [{ nativeId: `e${start}`, revision: null }], next: String(start + 1), complete: false };
          if (mode === 'empty') return { items: [], next: null, complete: true };
          const items = Array.from({ length: count }, (_, i) => ({ nativeId: `n${i + 1}`, revision: null }));
          if (mode === 'duplicate') items.push({ nativeId: 'n1', revision: null });
          return { items, next: null, complete: true };
        },
        async readPage(request) {
          const n = request.nativeId;
          if (mode === 'error-page' && n === 'n2') return { kind: 'error', nativeId: n, diagnostic: diag('readPage', 'SOURCE_RATE_LIMITED', 'too many requests', n), retryable: true, retryAfterMs: 5000 };
          if (mode === 'missing-page' && n === 'n2') return { kind: 'missing', nativeId: n, diagnostic: diag('readPage', 'SOURCE_ITEM_MISSING', 'deleted upstream', n) };
          if (mode === 'invalid-output') return { kind: 'ready', nativeId: n, pageId: request.pageId, markdown: 'not bytes' };
          const id = mode === 'wrong-id' ? `${request.pageId}-other` : request.pageId;
          const pagePath = mode === 'not-owned' ? `/elsewhere/${n}` : `${prefix}/${n}`;
          const leak = mode === 'leak' ? `\nSecret: ${settings.secretEcho ?? ''}` : '';
          const text = `---\nid: ${id}\npath: ${pagePath}\ntitle: Page ${n}\n---\n\n# Page ${n}\n\nText ${n}.${leak}\n\n![Picture](img/pic.png)\n`;
          return {
            kind: 'ready',
            nativeId: n,
            pageId: request.pageId,
            revision: null,
            normalizationVersion: descriptor.normalizationVersion,
            fetchedAt: new Date().toISOString(),
            document: `${n}.md`,
            markdown: new TextEncoder().encode(text),
            locations: { kind: 'identity', file: `${n}.md` },
            media: mode === 'omit-media' ? [] : [{ name: mode === 'escape-media' ? '../../escape.png' : 'img/pic.png', handle: `pic-${n}`, origin: null }],
            diagnostics: [],
          };
        },
        async readMedia(request) {
          if (mode === 'media-error' && request.nativeId === 'n2') return { kind: 'error', diagnostic: diag('readMedia', 'SOURCE_UNAVAILABLE', 'media server error', request.nativeId), retryable: true, retryAfterMs: null };
          return { kind: 'ready', bytes: PNG, mediaType: 'image/png', revision: null };
        },
        async close() {},
      };
    },
  };
}
