// A minimal Git content-source plugin for the dashboard tests, written against
// the former engine Git transport (`requestEgress` / `op.egress.spawn`). That
// transport was removed, so
// the plugin finds `requestEgress` absent and fails closed in create() with
// SOURCE_UNSUPPORTED (contract §4.1 MUST 4) before anything connects — on
// every platform. The dashboard tests assert that this is shown as "not
// supported", never as success. Imports nothing.
export const descriptor = {
  id: 'fixture-git',
  displayName: 'Fixture Git repository',
  packageVersion: 'ignored: the registry reads package.json',
  apiVersion: 1,
  normalizationVersion: 'fixture-git/1',
  configSchema: {
    type: 'object',
    title: 'Git repository',
    properties: {
      repository: { type: 'string', title: 'Repository URL', kind: 'url', maxLength: 2048 },
      branch: { type: 'string', title: 'Branch', minLength: 1, maxLength: 200 },
    },
    required: ['repository'],
  },
  credentialSchema: [{ name: 'token', label: 'Access token', required: false, description: 'HTTPS token for a private repository.' }],
  capabilities: { readMode: 'immutable-revision', media: false, originKinds: ['file'], preservesLayout: true },
  help: { summary: 'Test fixture: Markdown from a Git repository.', links: [], supported: ['Markdown files'], unsupported: ['everything else'] },
};

const unsupported = (message) => Object.assign(new Error(message), { code: 'SOURCE_UNSUPPORTED' });

export function createPlugin() {
  return {
    descriptor,
    validateConfig: () => ({ ok: true }),
    async create(settings, ctx) {
      if (typeof ctx.requestEgress !== 'function') throw unsupported('Git sources are not available in this build (the engine has no Git transport).');
      ctx.requestEgress({ kind: 'git', repository: settings.repository, auth: null });
      const run = async (op, args) => {
        if (!op.egress?.spawn) throw unsupported('no controlled Git transport in this operation');
        const result = await op.egress.spawn({ args, cwd: op.scanDir, maxStdoutBytes: 1024 * 1024 });
        if (result.outcome === 'exit' && result.exitCode === 0) return Buffer.from(result.stdout).toString('utf8');
        throw Object.assign(new Error(`git ${args[0]} failed`), { code: 'SOURCE_UNAVAILABLE' });
      };
      return {
        async checkConnection(op) {
          const out = await run(op, ['ls-remote', settings.repository, settings.branch ?? 'HEAD']);
          const revision = out.split(/\s/)[0] || null;
          return { ok: Boolean(revision), target: settings.repository, revision, binding: settings.repository, diagnostics: [] };
        },
        async beginScan() {
          throw unsupported('not used by the dashboard tests');
        },
        async listItems() {
          return { items: [], next: null, complete: true };
        },
        async readPage(request) {
          throw unsupported(`not used (${request.nativeId})`);
        },
        async readMedia() {
          throw unsupported('no media');
        },
        async close() {},
      };
    },
  };
}
