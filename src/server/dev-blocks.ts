// `foliwake dev`: the block catalog pages, in local and `--remote` mode alike
// (both read the block folders of the working directory):
//   /_dev/blocks               the navigator: a sidebar of every site block and
//                              its examples, one block at a time in the canvas
//                              (release-formats/catalog-nav.ts; developer view)
//   /_dev/blocks/<name>        one block: its examples, HTML, Markdown, problems
//   /_foliwake/blocks          the author navigator, as preview serves it
//   /_foliwake/blocks/<name>   one block of the author catalog
// Examples are `components/<name>/<name>.example.md`, rendered by the page
// pipeline (src/blocks/render.ts). A one-block page is the local page shell with
// only that block's stylesheets, so the site's styles and its loader
// (init(root, host)) apply as on a page; the navigator shows it in a frame.
import { BLOCK_CATALOG_PATH, CANVAS_THEME_SCRIPT, CATALOG_STYLE, blockComponents, blockLabel, catalogBlock, renderAuthorBlock, renderAuthorNavigator, renderCatalogNavigator } from '@foliwake/release-formats/block-catalog';
import { HTML_CONTRACT, SHELL_LANG } from '@foliwake/release-formats/constants';
import { shellStylesheets } from '@foliwake/release-formats/descriptor';
import { type RenderedBlock, type RenderedExample, catalogOf, exampleDiagnostics, renderBlockExamples } from '../blocks/render.js';
import { exampleFileOf } from '../blocks/examples.js';
import type { Diagnostic } from '../content/diagnostics.js';
import { readSiteCode } from '../content/site-code.js';
import { escapeHtml, renderPageShell } from './html.js';

export const DEV_BLOCKS_PATH = '/_dev/blocks';

const DEV_STYLE = `
.fw-catalog-meta { color: #52525b; font-size: 13px; }
.fw-catalog-problems { padding-left: 1.2rem; }
.fw-catalog-problems li { margin: .3rem 0; padding: .4rem .6rem; border-left: 4px solid #b00020; background: #fff5f5; color: #1b1b1b; }
.fw-catalog-problems li.warning { border-color: #a15c00; background: #fffaf0; }
.fw-catalog-status { font: 600 11px/1 system-ui, sans-serif; padding: .15rem .35rem; border-radius: .25rem; background: #e4e4e7; color: #18181b; }
.fw-catalog-status.error { background: #b00020; color: #fff; }
.fw-catalog details { margin: .5rem 0; }
.fw-catalog details pre { margin: .3rem 0 0; padding: .75rem; overflow: auto; background: #f4f4f5; color: #18181b; border-radius: .5rem; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
`;

export interface DevBlocksPage {
  status: number;
  html: string;
}

function problems(list: readonly Diagnostic[]): string {
  if (list.length === 0) return '';
  const items = list.map((d) => `<li class="${escapeHtml(d.severity)}"><code>${escapeHtml(`${d.file}:${d.line}:${d.column}`)}</code> <strong>${escapeHtml(d.code)}</strong> ${escapeHtml(d.message)}${d.fix ? `<br>Fix: ${escapeHtml(d.fix)}` : ''}</li>`);
  return `<ol class="fw-catalog-problems fw-catalog-chrome">${items.join('')}</ol>`;
}

function exampleSection(block: RenderedBlock, example: RenderedExample): string {
  const render = example.html === null ? '<p class="fw-catalog-missing fw-catalog-chrome">Not rendered: the example has errors (above).</p>' : `<div class="fw-catalog-render">\n${example.html}\n</div>`;
  const html = example.html === null ? '' : `<details class="fw-catalog-chrome"><summary>HTML</summary><pre><code>${escapeHtml(example.html)}</code></pre></details>`;
  return `<div class="fw-catalog-example" id="${escapeHtml(`${block.name}--${example.id}`)}" data-example="${escapeHtml(example.id)}">
<h3 class="fw-catalog-chrome">${escapeHtml(example.title)} <span class="fw-catalog-meta">${escapeHtml(`${block.file}:${example.line}`)} · {#${escapeHtml(example.id)}}</span></h3>
${problems(example.diagnostics)}${render}
${html}
<details class="fw-catalog-chrome"><summary>Markdown</summary><pre><code>${escapeHtml(example.markdown)}</code></pre></details>
</div>`;
}

function blockSection(block: RenderedBlock, lang: string): string {
  const errors = exampleDiagnostics([block]).filter((d) => d.severity === 'error').length;
  const head = `<h2 class="fw-catalog-chrome">${escapeHtml(blockLabel(block, lang))} <code>:::${escapeHtml(block.name)}</code>${errors ? ` <span class="fw-catalog-status error">${errors} error(s)</span>` : ''}</h2>`;
  if (block.file === null) {
    return `<div class="fw-catalog-block" id="block-${escapeHtml(block.name)}" data-block="${escapeHtml(block.name)}">\n${head}
<p class="fw-catalog-missing fw-catalog-chrome">No example yet. Create <code>${escapeHtml(exampleFileOf(block.name))}</code>: a line <code>&lt;!-- example: Title --&gt;</code> before each example, then the block as an author writes it (<code>:::${escapeHtml(block.name)}</code> … <code>:::</code>).</p>\n</div>`;
  }
  return `<div class="fw-catalog-block" id="block-${escapeHtml(block.name)}" data-block="${escapeHtml(block.name)}">\n${head}
<p class="fw-catalog-meta fw-catalog-chrome">${escapeHtml(block.file)} · ${block.examples.length} example(s)</p>
${problems(block.diagnostics)}${block.introHtml ?? ''}
${block.examples.map((example) => exampleSection(block, example)).join('\n')}
</div>`;
}

function blockErrors(block: RenderedBlock): number {
  return block.diagnostics.filter((d) => d.severity === 'error').length;
}

function developerBlockBody(block: RenderedBlock, lang: string): string {
  return `<div class="fw-catalog" data-foliwake-dev-blocks>
<style>${CATALOG_STYLE}${DEV_STYLE}</style>
${CANVAS_THEME_SCRIPT}
<p class="fw-catalog-chrome fw-catalog-up"><a href="${DEV_BLOCKS_PATH}#block-${escapeHtml(block.name)}" target="_top">All blocks</a></p>
${blockSection(block, lang)}
</div>`;
}

function developerNavigator(blocks: readonly RenderedBlock[], lang: string): string {
  const errors = exampleDiagnostics(blocks).filter((d) => d.severity === 'error').length;
  const examples = blocks.reduce((sum, block) => sum + block.examples.length, 0);
  return renderCatalogNavigator({
    title: 'Blocks',
    lang,
    base: DEV_BLOCKS_PATH,
    diagnostics: true,
    intro: `<p>${blocks.length} block(s), ${examples} example(s), ${errors} error(s). Examples are <code>components/&lt;name&gt;/&lt;name&gt;.example.md</code>, rendered by the engine with this checkout's CSS and JavaScript. Pick a block on the left (<kbd>/</kbd> filters). Author view: <a href="${BLOCK_CATALOG_PATH}">${BLOCK_CATALOG_PATH}</a> · diagnostics: <a href="/_dev/diagnostics">/_dev/diagnostics</a></p>`,
    blocks: blocks.map((block) => ({
      name: block.name,
      label: blockLabel(block, lang),
      missing: block.file === null,
      errors: blockErrors(block),
      examples: block.examples.map((e) => ({ id: e.id, title: e.title, errors: e.diagnostics.filter((d) => d.severity === 'error').length })),
    })),
  });
}

function definitionsProblem(issues: readonly { file: string; pointer: string; message: string }[]): string {
  const items = issues.map((i) => `<li><code>${escapeHtml(`${i.file}${i.pointer ? ` ${i.pointer}` : ''}`)}</code> ${escapeHtml(i.message)}</li>`).join('');
  return `<div class="fw-catalog"><style>${CATALOG_STYLE}${DEV_STYLE}</style><h1 class="fw-catalog-chrome">Blocks</h1><p class="fw-catalog-chrome">The block definitions are invalid, so no example can be rendered:</p><ol class="fw-catalog-problems fw-catalog-chrome">${items}</ol></div>`;
}

/** The catalog page for `pathname`, or null when it is not a catalog path. */
export async function devBlocksPage(cwd: string, pathname: string, lang: string = SHELL_LANG): Promise<DevBlocksPage | null> {
  const oneOf = (base: string): string | null => (pathname.startsWith(`${base}/`) && !pathname.slice(base.length + 1).includes('/') ? pathname.slice(base.length + 1) : null);
  const author = pathname === BLOCK_CATALOG_PATH;
  const authorOne = oneOf(BLOCK_CATALOG_PATH);
  const single = oneOf(DEV_BLOCKS_PATH);
  if (!author && authorOne === null && pathname !== DEV_BLOCKS_PATH && single === null) return null;
  const siteCode = await readSiteCode(cwd);
  const page = (body: string, components: readonly string[], status = 200): DevBlocksPage => ({
    status,
    html: renderPageShell({ page: { title: 'Blocks', description: null, body }, lang, htmlContract: HTML_CONTRACT, componentCss: shellStylesheets([...components], siteCode.descriptor) }),
  });
  const definitionIssues = siteCode.issues.filter((issue) => issue.code === 'BLOCKS_PACK_INVALID' || issue.code === 'BLOCKS_PACK_AMBIGUOUS');
  if (definitionIssues.length > 0) return page(definitionsProblem(definitionIssues), [], 500);
  const blocks = await renderBlockExamples({ codeRoot: cwd, siteCode, only: authorOne ?? single ?? undefined });
  if (author) return { status: 200, html: renderAuthorNavigator(catalogOf(blocks), { lang }) };
  if (authorOne !== null) {
    const block = catalogBlock(catalogOf(blocks), authorOne);
    return block ? page(renderAuthorBlock(block, { lang }), blockComponents(block)) : null;
  }
  if (single === null) return { status: 200, html: developerNavigator(blocks, lang) };
  const block = blocks.find((b) => b.name === single);
  if (!block) return null;
  return page(developerBlockBody(block, lang), block.examples.flatMap((example) => example.components));
}
