// `cli-push`: pages pushed by the CLI (`foliwake preview` in a project folder,
// core `sources.push`). The server keeps the
// last pushes as folders under the site's state and reads the current one with
// the Markdown folder reader. It is a snapshot source: a push is synced into a
// snapshot and selected like a Drive or Git source, so preview, publish, `expect`
// and the page ledger work as for those.
import type { PluginDescriptor, SourcePlugin } from '../plugin-api.js';
import { LOCAL_MARKDOWN_NORMALIZATION, createSession } from '../local-markdown/index.js';

export const CLI_PUSH_ID = 'cli-push';

export const descriptor: PluginDescriptor = {
  id: CLI_PUSH_ID,
  displayName: 'Pushed from a project folder',
  packageVersion: '0.0.0', // the registry records the engine's package version
  apiVersion: 1,
  // The Markdown folder reader's own output, so its version: a change there is a change here.
  normalizationVersion: LOCAL_MARKDOWN_NORMALIZATION,
  configSchema: {
    type: 'object',
    title: 'Pushed from a project folder',
    properties: {
      root: {
        type: 'string',
        title: 'Pushed pages',
        description: 'Where the server keeps the pages pushed by `foliwake preview` (the current push).',
        kind: 'server-path',
        minLength: 1,
        maxLength: 4096,
      },
    },
    required: ['root'],
  },
  credentialSchema: [],
  capabilities: { readMode: 'observed-current', media: true, originKinds: ['file'], preservesLayout: true },
  help: {
    summary: "Pages and images of a project's content/ folder, sent by `foliwake preview` from the project folder.",
    links: [],
    supported: [
      'Foliwake Markdown with front matter (id, path, title) and component fences',
      'Local raster images referenced relative to the page',
    ],
    unsupported: ['Files and folders whose names start with "."', 'Symbolic links', 'Remote images'],
  },
};

export function createPlugin(): SourcePlugin {
  return {
    descriptor,
    validateConfig(settings) {
      return typeof settings.root === 'string' && settings.root !== ''
        ? { ok: true }
        : {
            ok: false,
            diagnostics: [
              { field: 'root', code: 'SOURCE_CONFIG_INVALID', message: '"root" must name the folder of pushed pages' },
            ],
          };
    },
    async create(settings, ctx) {
      return createSession(settings, ctx);
    },
  };
}
