// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// The first conversion phase: which media items and files a body embeds (<drupal-media> and uploaded
// <img data-entity-type="file">), so the caller can fetch them before toMarkdown renders the body.
import type { EmbedKey } from './convert-types.js';
import { attr, type ElementNode, type HtmlNode } from './html.js';

export const isUuid = (value: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

/** The embed an element is, when it is one (its uuid is not checked here). */
function embedKeyOf(node: ElementNode): EmbedKey | null {
  let key: EmbedKey | null = null;
  if (node.name === 'drupal-media' && attr(node, 'data-entity-type') === 'media') {
    key = { kind: 'media', uuid: attr(node, 'data-entity-uuid') ?? '' };
  }
  if (node.name === 'img' && attr(node, 'data-entity-type') === 'file') {
    key = { kind: 'file', uuid: attr(node, 'data-entity-uuid') ?? '' };
  }
  return key;
}

/** Appends the embeds of `list` (depth first) to `out`, each key once (`seen`). */
function walkEmbeds(list: HtmlNode[], out: EmbedKey[], seen: Set<string>): void {
  for (const node of list) {
    if (node.type !== 'element') continue;
    const key = embedKeyOf(node);
    if (key && isUuid(key.uuid) && !seen.has(`${key.kind}:${key.uuid}`)) {
      seen.add(`${key.kind}:${key.uuid}`);
      out.push(key);
    }
    walkEmbeds(node.children, out, seen);
  }
}

/** The embedded media of a body, in document order (each key once). */
export function collectEmbeds(nodes: HtmlNode[]): EmbedKey[] {
  const out: EmbedKey[] = [];
  walkEmbeds(nodes, out, new Set());
  return out;
}
