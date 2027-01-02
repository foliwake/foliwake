// Block examples through the page pipeline: each example of
// `components/<name>/<name>.example.md` (examples.ts) becomes a small page —
// generated front matter, a `# Example` heading, then the example's Markdown —
// and goes through processPage() with the site's block definitions, exactly
// as a page of the site would. The generated heading is removed from the
// output; diagnostics point at the example file's own lines.
//
// One reading for every caller: `foliwake dev` (/_dev/blocks, /_foliwake/blocks),
// `foliwake blocks render`, `page check` and the code release (the author catalog).
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { HTML_CONTRACT } from '@foliwake/release-formats/constants';
import type { BlockCatalog, CatalogBlock } from '@foliwake/release-formats/block-catalog';
import { BLOCK_CATALOG_SCHEMA } from '@foliwake/release-formats/block-catalog';
import { type Diagnostic, makeDiagnostic, sortDiagnostics } from '../content/diagnostics.js';
import { processPage } from '../content/page.js';
import type { SiteCode } from '../content/site-code.js';
import { exampleMediaProvider } from './media.js';
import { type ExampleSource, exampleFileOf, parseExampleFile } from './examples.js';

export interface RenderedExample {
  id: string;
  title: string;
  markdown: string;
  /** first line of `markdown` in the example file */
  line: number;
  /** the engine's HTML; null when the example has errors */
  html: string | null;
  /** the blocks the example uses */
  components: string[];
  diagnostics: Diagnostic[];
}

export interface RenderedBlock {
  name: string;
  labels: Readonly<Record<string, string>>;
  /** the example file, or null when the block has none yet */
  file: string | null;
  introHtml: string | null;
  examples: RenderedExample[];
  /** problems of the file itself (not of one example) */
  diagnostics: Diagnostic[];
}

export interface RenderExamplesOptions {
  /** the site's code root (components/ is read from it) */
  codeRoot: string;
  siteCode: SiteCode;
  /** URL of a code-root-relative image file; default `/<path>` (dev serves components/ there) */
  urlOf?: (codePath: string) => string;
  /** render only this block (a one-block catalog page) */
  only?: string;
}

const GENERATED_H1 = /<h1\b[^>]*>[\s\S]*?<\/h1>\n?/;
const PREFIX_LINES = 8; // front matter (6 lines), `# Example`, a blank line

/** Root-relative URL of a code file, each segment encoded. */
export function codeFileUrl(codePath: string): string {
  return `/${codePath.split('/').map(encodeURIComponent).join('/')}`;
}

function pageText(title: string, markdown: string, authoringDefault: string | null): string {
  // A dialect is named only without a site default, so a site's own default applies as on its pages.
  const front = `title: ${JSON.stringify(title)}\n${authoringDefault === null ? 'authoring: blocks-v2' : '# the site default dialect'}`;
  return `---\nid: block-example\npath: /block-example\n${front}\n---\n# Example\n\n${markdown}`;
}

async function renderOne(options: RenderExamplesOptions, file: string, source: Pick<ExampleSource, 'title' | 'markdown' | 'line'>): Promise<{ html: string | null; components: string[]; diagnostics: Diagnostic[] }> {
  const { codeRoot, siteCode } = options;
  const media = exampleMediaProvider(codeRoot, options.urlOf ?? codeFileUrl);
  const { result } = await processPage({
    cwd: codeRoot,
    contentRoot: path.join(codeRoot, 'components'),
    absoluteFile: path.join(codeRoot, ...file.split('/')),
    sourceRead: { text: pageText(source.title, source.markdown, siteCode.authoringDefault) },
    media,
    siteBlocks: { pack: siteCode.pack },
    authoringDefault: siteCode.authoringDefault,
    readers: siteCode.settings.readers,
  });
  const diagnostics = result.diagnostics.map((d) => ({ ...d, line: Math.max(1, source.line + d.line - PREFIX_LINES - 1) }));
  const failed = result.body === null || diagnostics.some((d) => d.severity === 'error');
  return { html: failed ? null : result.body!.replace(GENERATED_H1, ''), components: [...result.components].map(String), diagnostics };
}

async function renderBlock(options: RenderExamplesOptions, name: string, labels: Readonly<Record<string, string>>): Promise<RenderedBlock> {
  const file = exampleFileOf(name);
  let text: string;
  try {
    text = await readFile(path.join(options.codeRoot, ...file.split('/')), 'utf8');
  } catch {
    return { name, labels, file: null, introHtml: null, examples: [], diagnostics: [] };
  }
  const parsed = parseExampleFile(text);
  const diagnostics = parsed.problems.map((p) => makeDiagnostic({ code: p.code, file, line: p.line, component: name, message: p.message }));
  let introHtml: string | null = null;
  if (parsed.intro !== '') {
    // The intro's own `# Title` is the block heading of the catalog: dropped, its line kept for the line numbers.
    const intro = await renderOne(options, file, { title: name, markdown: parsed.intro.replace(/^#[ \t][^\n]*/m, ''), line: parsed.introLine });
    diagnostics.push(...intro.diagnostics);
    introHtml = intro.html;
  }
  const examples: RenderedExample[] = [];
  for (const source of parsed.examples) {
    if (source.problems.length > 0) {
      const diagnostics = source.problems.map((p) => makeDiagnostic({ code: p.code, file, line: p.line, component: name, message: p.message }));
      examples.push({ id: source.id, title: source.title, markdown: source.markdown.trim(), line: source.line, html: null, components: [], diagnostics });
      continue;
    }
    const rendered = await renderOne(options, file, source);
    if (rendered.html !== null && !rendered.components.includes(name)) {
      rendered.diagnostics.push(makeDiagnostic({ code: 'EXAMPLE_BLOCK_UNUSED', file, line: Math.max(1, source.line - 1), component: name, message: `The example "${source.title}" does not use \`:::${name}\`.`, fix: `Add a \`:::${name}\` block under the heading, or move the example to the file of the block it shows.` }));
      rendered.html = null;
    }
    examples.push({ id: source.id, title: source.title, markdown: source.markdown.trim(), line: source.line, ...rendered, diagnostics: sortDiagnostics(rendered.diagnostics) });
  }
  return { name, labels, file, introHtml, examples, diagnostics: sortDiagnostics(diagnostics) };
}

/** Every site block with its rendered examples, by name. Without valid block definitions: none. */
export async function renderBlockExamples(options: RenderExamplesOptions): Promise<RenderedBlock[]> {
  const pack = options.siteCode.pack;
  if (!pack) return [];
  const blocks: RenderedBlock[] = [];
  for (const [name, block] of [...pack.blocks].sort(([a], [b]) => (a < b ? -1 : 1))) if (options.only === undefined || name === options.only) blocks.push(await renderBlock(options, name, block.labels));
  return blocks;
}

/** Every diagnostic of the examples (file problems and each example's). */
export function exampleDiagnostics(blocks: readonly RenderedBlock[]): Diagnostic[] {
  return sortDiagnostics(blocks.flatMap((block) => [...block.diagnostics, ...block.examples.flatMap((example) => example.diagnostics)]));
}

/**
 * A block's `presets` (keys for authoring tools) must be examples that render without errors: an editor offers
 * them as ready-made content. A preset whose example has errors gets BLOCK_PRESET_UNKNOWN at the block's
 * definition (its own errors are reported at the example); one that is not in the file at all is reported by
 * the site code (content/site-code.ts).
 */
export function presetDiagnostics(blocks: readonly RenderedBlock[], pack: SiteCode['pack']): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const rendered of blocks) {
    const presets = pack?.blocks.get(rendered.name)?.authoring.presets ?? [];
    presets.forEach((id, index) => {
      const example = rendered.examples.find((candidate) => candidate.id === id);
      if (!example || example.html !== null) return;
      diagnostics.push(makeDiagnostic({
        code: 'BLOCK_PRESET_UNKNOWN',
        file: `components/${rendered.name}/${rendered.name}.json`,
        component: rendered.name,
        message: `/presets/${index}: the example "${id}" has errors, so editors cannot offer it as ready-made content.`,
        fix: `Fix the example "${id}" in ${rendered.file}, or remove the preset.`,
      }));
    });
  }
  return diagnostics;
}

/** The author catalog (release-formats/block-catalog.ts) of rendered examples. */
export function catalogOf(blocks: readonly RenderedBlock[], htmlContract: number = HTML_CONTRACT): BlockCatalog {
  const entries: CatalogBlock[] = blocks.map((block) => ({
    name: block.name,
    labels: { ...block.labels },
    introHtml: block.introHtml,
    examples: block.examples.filter((e) => e.html !== null).map((e) => ({ id: e.id, title: e.title, markdown: e.markdown, html: e.html!, components: e.components })),
  }));
  return { schema: BLOCK_CATALOG_SCHEMA, htmlContract, blocks: entries };
}
