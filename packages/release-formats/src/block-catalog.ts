// The author catalog of a site's blocks: each block
// with its label and the examples of `components/<name>/<name>.example.md` —
// the Markdown to write and the HTML the engine made of it. The engine renders
// it (src/blocks/render.ts); a code release stores it as BLOCK_CATALOG_FILE,
// the preview origin serves it at BLOCK_CATALOG_PATH, `foliwake dev` too.
import { CANVAS_THEME_SCRIPT, renderCatalogNavigator } from './catalog-nav.js';
import { escapeHtml } from './html.js';

export { CANVAS_THEME_SCRIPT, type NavBlock, type NavExample, type NavigatorPage, renderCatalogNavigator } from './catalog-nav.js';

export const BLOCK_CATALOG_SCHEMA = 'foliwake-block-catalog/1';
/** Generated at the code release root (next to blocks.json); never an input. */
export const BLOCK_CATALOG_FILE = 'blocks-catalog.json';
/** Where preview (and `foliwake dev`) serve the author catalog. Never a page path (pages have no `_`). */
export const BLOCK_CATALOG_PATH = '/_foliwake/blocks';
/**
 * The URL prefix of a code file in a stored catalog: the origin replaces it by
 * the code base of the release it serves (`/code/<cd>/`), which the catalog
 * cannot name, being part of that release.
 */
export const CATALOG_CODE_PREFIX = '/_foliwake/blocks/code/';

export interface CatalogExample {
  id: string;
  title: string;
  /** the Markdown an author writes */
  markdown: string;
  /** the engine's HTML of it */
  html: string;
  /** the blocks it uses (their stylesheets are linked) */
  components: string[];
}

export interface CatalogBlock {
  name: string;
  /** language → label (the block definition's `label`) */
  labels: Record<string, string>;
  introHtml: string | null;
  examples: CatalogExample[];
}

export interface BlockCatalog {
  schema: typeof BLOCK_CATALOG_SCHEMA;
  htmlContract: number;
  blocks: CatalogBlock[];
}

/** A stored catalog, or null when it is not one. */
export function parseBlockCatalog(value: unknown): BlockCatalog | null {
  if (value === null || typeof value !== 'object') return null;
  const catalog = value as Partial<BlockCatalog>;
  if (catalog.schema !== BLOCK_CATALOG_SCHEMA || !Array.isArray(catalog.blocks) || typeof catalog.htmlContract !== 'number') return null;
  return catalog as BlockCatalog;
}

/** Every block an example of the catalog uses (for the stylesheet links). */
export function catalogComponents(catalog: BlockCatalog): string[] {
  return [...new Set(catalog.blocks.flatMap((block) => block.examples.flatMap((example) => example.components)))].sort();
}

/** The label of a block in `lang`, else English, else any, else its name. */
export function blockLabel(block: Pick<CatalogBlock, 'name' | 'labels'>, lang: string): string {
  const labels = block.labels ?? {};
  return labels[lang] ?? labels.en ?? Object.values(labels)[0] ?? block.name;
}

// Scoped to the catalog's own markup: the examples keep the site's styles only.
export const CATALOG_STYLE = `
.fw-catalog-chrome { font-family: system-ui, sans-serif; }
.fw-catalog-block { margin: 1rem 0 2.5rem; }
.fw-catalog-up { margin: 0; font-size: 13px; }
html[data-catalog-framed] .fw-catalog-up { display: none; }
.fw-catalog-example { margin: 1.5rem 0; }
.fw-catalog-pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); gap: 1rem; align-items: start; }
.fw-catalog-caption { font: 600 12px/1.4 system-ui, sans-serif; text-transform: uppercase; letter-spacing: .04em; color: #52525b; margin: 0 0 .3rem; }
.fw-catalog-source pre { margin: 0; padding: .75rem; overflow: auto; background: #f4f4f5; color: #18181b; border-radius: .5rem; font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; }
.fw-catalog-render { padding: .75rem; border: 1px dashed #a1a1aa; border-radius: .5rem; }
.fw-catalog-missing { color: #52525b; font-style: italic; }
`;

function exampleMarkup(block: CatalogBlock, example: CatalogExample, codeBase: string): string {
  const html = codeBase === CATALOG_CODE_PREFIX ? example.html : example.html.split(CATALOG_CODE_PREFIX).join(codeBase);
  return `<div class="fw-catalog-example" id="${escapeHtml(`${block.name}--${example.id}`)}">
<h3 class="fw-catalog-chrome">${escapeHtml(example.title)}</h3>
<div class="fw-catalog-pair">
<div class="fw-catalog-source"><p class="fw-catalog-caption">Write</p><pre><code>${escapeHtml(example.markdown)}</code></pre></div>
<div class="fw-catalog-look"><p class="fw-catalog-caption">Looks like</p><div class="fw-catalog-render">
${html}
</div></div>
</div>
</div>`;
}

/** The intro of the author catalog. */
export const AUTHOR_INTRO = '<p>The blocks of this site: for each, the Markdown to write and how it looks. A block starts with a line <code>:::name</code> and ends with a line <code>:::</code>.</p>';

/** The block of the catalog named `name`, or null. */
export function catalogBlock(catalog: BlockCatalog, name: string): CatalogBlock | null {
  return catalog.blocks.find((block) => block.name === name) ?? null;
}

/** Every block one block's examples use (the stylesheets of its one-block page). */
export function blockComponents(block: CatalogBlock): string[] {
  return [...new Set(block.examples.flatMap((example) => example.components))].sort();
}

/**
 * The body of the one-block author page `<BLOCK_CATALOG_PATH>/<name>` (inside
 * <main>; the navigator shows it in its canvas). `codeBase` replaces
 * CATALOG_CODE_PREFIX in the stored HTML (the origin passes `/code/<cd>/`).
 */
export function renderAuthorBlock(block: CatalogBlock, { lang = 'en', codeBase = CATALOG_CODE_PREFIX }: { lang?: string; codeBase?: string } = {}): string {
  const examples = block.examples.length > 0 ? block.examples.map((example) => exampleMarkup(block, example, codeBase)).join('\n') : '<p class="fw-catalog-missing fw-catalog-chrome">No example yet.</p>';
  return `<div class="fw-catalog" data-foliwake-catalog>
<style>${CATALOG_STYLE}</style>
${CANVAS_THEME_SCRIPT}
<p class="fw-catalog-chrome fw-catalog-up"><a href="${escapeHtml(`${BLOCK_CATALOG_PATH}#block-${block.name}`)}" target="_top">All blocks</a></p>
<div class="fw-catalog-block" id="block-${escapeHtml(block.name)}" data-block="${escapeHtml(block.name)}">
<h2 class="fw-catalog-chrome">${escapeHtml(blockLabel(block, lang))} <code>:::${escapeHtml(block.name)}</code></h2>
${block.introHtml ?? ''}
${examples}
</div>
</div>`;
}

/** The author catalog navigator (BLOCK_CATALOG_PATH): a whole HTML document. */
export function renderAuthorNavigator(catalog: BlockCatalog, { lang = 'en' }: { lang?: string } = {}): string {
  return renderCatalogNavigator({
    title: 'Blocks',
    lang,
    base: BLOCK_CATALOG_PATH,
    intro: AUTHOR_INTRO,
    diagnostics: false,
    blocks: catalog.blocks.map((block) => ({ name: block.name, label: blockLabel(block, lang), errors: 0, missing: false, examples: block.examples.map((e) => ({ id: e.id, title: e.title, errors: 0 })) })),
  });
}
