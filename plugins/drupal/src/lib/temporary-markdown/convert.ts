// Drupal `basic_html` → Foliwake Markdown (DR-5, DR-9). TEMPORARY: part of the isolated conversion behind
// ../convert-temporary.ts (see its header). Two phases, so the caller can fetch embedded media between them:
// collectEmbeds(tree) names what the body embeds; toMarkdown(tree, context) renders with the resolved embeds
// and link targets.
import { blocks } from './blocks.js';
import type { ConvertContext, Converted } from './convert-types.js';
import type { HtmlNode } from './html.js';
import type { Conversion } from './report.js';
import { summaryOf } from './summary.js';

export type {
  Block,
  ConvertContext,
  Converted,
  EmbedKey,
  EmbedTarget,
  LinkRequest,
  LinkTarget,
  Problem,
} from './convert-types.js';
export { collectEmbeds, isUuid } from './embeds.js';
export { destination, escapeInline, escapeLineStart } from './escape.js';
export { UNSUPPORTED } from './report.js';
export { summaryOf } from './summary.js';

/**
 * Converts a parsed body to Markdown blocks.
 *
 * Drupal HTML is NOT a new input format: the supported subset is converted
 * to CommonMark that the engine's normal content pipeline validates and
 * renders; everything else is reported as a problem naming the element (or
 * attribute) and the reason, and the page becomes an `error` (no successful
 * partial page, nothing silently dropped).
 *
 * Supported: paragraphs, h2–h4, strong/em, links, ul/ol (nested, ol start),
 * blockquote, line breaks, images embedded as <drupal-media> or
 * <img data-entity-type="file" data-entity-uuid>. Unsupported: everything
 * else (tables, iframes/embeds, inline styles, scripts, classes, other
 * headings, captions, remote images, …).
 */
export function toMarkdown(nodes: HtmlNode[], context: ConvertContext): Converted {
  const c: Conversion = { context, problems: [], warnings: [] };
  const result = blocks(c, nodes, null);
  if (c.problems.length) return { ok: false, problems: c.problems, warnings: c.warnings };
  return { ok: true, blocks: result, summary: summaryOf(nodes), warnings: c.warnings };
}
