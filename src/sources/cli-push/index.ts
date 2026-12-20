// `cli-push`: pages pushed by the CLI (`foliwake preview` in a project folder,
// core `sources.push`). The server keeps the
// last pushes as folders under the site's state and reads the current one with
// the Markdown folder reader. It is a snapshot source: a push is synced into a
// snapshot and selected like a Drive or Git source, so preview, publish, `expect`
// and the page ledger work as for those.
import { stat } from 'node:fs/promises';

import type {
  ConnectionResult,
  PluginDescriptor,
  SourceDiagnostic,
  SourcePlugin,
  SourceSession,
} from '../plugin-api.js';
import { LOCAL_MARKDOWN_NORMALIZATION, createSession } from '../local-markdown/index.js';

export const CLI_PUSH_ID = 'cli-push';

/** Why a source that was never pushed to has no pages: said in place of the folder reader's missing-folder error. */
export const NOTHING_PUSHED =
  'nothing has been sent yet: run `foliwake preview` in the project folder linked to this site';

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
      'Data files a page links, their companion files and pointer files (<file>.ptr), on a site with data files',
      'Table files (.csv, .json, .jsonl) the collections of a site with collections name: read, never served',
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
      return withPushHint(createSession(settings, ctx), settings.root, ctx.sourceId);
    },
  };
}

/** Whether a push has made the folder of current pages (`root`, absolute: a link to the latest push). */
export async function pushArrived(root: unknown): Promise<boolean> {
  if (typeof root !== 'string') return false;
  return stat(root).then(
    () => true,
    () => false,
  );
}

function nothingPushedCheck(root: unknown, sourceId: string): ConnectionResult {
  const diagnostic: SourceDiagnostic = {
    code: 'SOURCE_UNAVAILABLE',
    severity: 'error',
    operation: 'checkConnection',
    source: sourceId,
    nativeId: null,
    origin: null,
    message: NOTHING_PUSHED,
    fix: null,
    retryable: false,
  };
  return { ok: false, target: String(root), revision: null, binding: null, diagnostics: [diagnostic] };
}

// Before the first push there is no folder to read: say how pages arrive instead of naming a server path.
function withPushHint(session: SourceSession, root: unknown, sourceId: string): SourceSession {
  return {
    ...session,
    async checkConnection(op) {
      if (!(await pushArrived(root))) return nothingPushedCheck(root, sourceId);
      return session.checkConnection(op);
    },
    async beginScan(scope, op) {
      if (!(await pushArrived(root))) throw new Error(NOTHING_PUSHED);
      return session.beginScan(scope, op);
    },
  };
}
