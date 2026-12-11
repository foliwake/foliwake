// A minimal content-source plugin: the pages of one JSON file on the server, without media.
// It implements the @foliwake/plugin-api types and nothing else; a scan pins the file as it was
// read, so later reads of that scan never see a newer version. Walkthrough:
// docs/writing-a-source-plugin.md.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { PageResult, PluginDescriptor, SourceDiagnostic, SourcePlugin, SourceSession } from '@foliwake/plugin-api';

/** The upstream: `{ "revision": "r1", "pages": [{ "name": "intro", "title": "Intro", "body": "Hello." }] }`. */
interface PagesFile {
  revision: string;
  pages: Array<{ name: string; title: string; body: string }>;
}

export const descriptor: PluginDescriptor = {
  id: 'pages-file',
  displayName: 'Pages file',
  packageVersion: '0.0.0',
  apiVersion: 1,
  normalizationVersion: 'pages-file/1',
  configSchema: {
    type: 'object',
    properties: { file: { type: 'string', title: 'Pages file', kind: 'server-path' } },
    required: ['file'],
  },
  credentialSchema: [],
  capabilities: { readMode: 'immutable-revision', media: false, originKinds: ['element'], preservesLayout: false },
  help: { summary: 'Pages from one JSON file.', links: [], supported: ['title and text'], unsupported: ['images'] },
};

async function readPagesFile(file: string): Promise<PagesFile> {
  return JSON.parse(await readFile(file, 'utf8')) as PagesFile;
}

// A front-matter value as a quoted YAML string (JSON is valid YAML), so `:`, `#` or `true` stay text.
const yamlString = (value: string): string => JSON.stringify(value);

function pageMarkdown(pageId: string, page: PagesFile['pages'][number]): Uint8Array {
  const title = `title: ${yamlString(page.title)}`;
  const frontMatter = ['---', `id: ${pageId}`, `path: ${yamlString(`/${page.name}`)}`, title, '---'];
  const text = [...frontMatter, '', `# ${page.title}`, '', page.body, ''].join('\n');
  return new TextEncoder().encode(text);
}

function openSession(sourceId: string, file: string): SourceSession {
  const scans = new Map<string, PagesFile>();
  const scanned = (scanId: string): PagesFile => scans.get(scanId) ?? { revision: '', pages: [] };

  async function checkConnection(): ReturnType<SourceSession['checkConnection']> {
    const { revision } = await readPagesFile(file);
    return { ok: true, target: path.basename(file), revision, binding: null, diagnostics: [] };
  }

  async function beginScan(): ReturnType<SourceSession['beginScan']> {
    const data = await readPagesFile(file);
    const scanId = `scan-${scans.size + 1}`;
    scans.set(scanId, data);
    return { scanId, consistency: 'immutable-revision', revision: data.revision, binding: null };
  }

  async function listItems(scanId: string): ReturnType<SourceSession['listItems']> {
    const { revision, pages } = scanned(scanId);
    const items = pages.map((page) => ({ nativeId: page.name, revision, title: page.title }));
    return { items, next: null, complete: true };
  }

  async function readPage(request: Parameters<SourceSession['readPage']>[0]): Promise<PageResult> {
    const { revision, pages } = scanned(request.scanId);
    const page = pages.find((candidate) => candidate.name === request.nativeId);
    if (!page) return missingPage(sourceId, request.nativeId);
    const origin = { kind: 'element', document: page.name, tab: null, element: 'body', field: null } as const;
    return {
      kind: 'ready',
      nativeId: page.name,
      pageId: request.pageId,
      revision,
      normalizationVersion: descriptor.normalizationVersion,
      fetchedAt: new Date().toISOString(),
      document: `${page.name}.md`,
      markdown: pageMarkdown(request.pageId, page),
      locations: { kind: 'ranges', ranges: [{ fromLine: 7, toLine: 9, origin }] },
      media: [],
      diagnostics: [],
    };
  }

  async function readMedia(): ReturnType<SourceSession['readMedia']> {
    const diagnostic = problem(sourceId, 'readMedia', 'SOURCE_UNSUPPORTED', 'This source has no media.', null);
    return { kind: 'error', diagnostic, retryable: false, retryAfterMs: null };
  }

  async function close(): Promise<void> {
    scans.clear();
  }

  return { checkConnection, beginScan, listItems, readPage, readMedia, close };
}

function missingPage(sourceId: string, nativeId: string): PageResult {
  const diagnostic = problem(sourceId, 'readPage', 'SOURCE_ITEM_MISSING', 'The page is not in the file.', nativeId);
  return { kind: 'missing', nativeId, diagnostic };
}

function problem(
  source: string,
  operation: SourceDiagnostic['operation'],
  code: SourceDiagnostic['code'],
  message: string,
  nativeId: string | null,
): SourceDiagnostic {
  return { code, severity: 'error', operation, source, nativeId, origin: null, message, fix: null, retryable: false };
}

export function createPlugin(): SourcePlugin {
  return {
    descriptor,
    validateConfig: () => ({ ok: true }),
    create: async (settings, ctx) => openSession(ctx.sourceId, String(settings['file'])),
  };
}
