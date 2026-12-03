// The inline content of a Markdown lesson (mdast phrasing) as Docs text runs, and the images a lesson inserts.
// Text, bold, italic, inline code (a monospace run), hard breaks (a soft line break in Docs) and links (outside
// blocks) carry over; a link to a page of the site (`/lessons/x`) is written under the site's address, which the
// reader turns back into the root path. Anything else is a problem that keeps the lesson in Markdown.
import type { Image, Nodes, PhrasingContent } from 'mdast';

import { type DocsInlineObject, type DocsRun, type DocsRunStyle, textRun } from './docs-json.js';

/** An image the document inserts: the file it comes from, relative to the lesson file. */
export interface LessonImage {
  objectId: string;
  url: string;
}

export interface InlineContext {
  /** the lesson's problems, each with its line ("line 12: …") */
  problems: string[];
  images: LessonImage[];
  inlineObjects: Record<string, DocsInlineObject>;
  /** the site's address (`https://site.example`) a root link is written under; null: a root link is a problem */
  siteUrl?: string | null;
}

/** Where a node is, for a problem. */
export const lineOf = (node: Nodes): string => `line ${node.position?.start.line ?? '?'}`;

/** A Docs inline image for a Markdown image (its file is read later, by the caller). */
export function imageRun(ctx: InlineContext, image: Image): DocsRun {
  const objectId = `kix.image${ctx.images.length + 1}`;
  ctx.images.push({ objectId, url: image.url });
  const embeddedObject = { description: image.alt ?? '', imageProperties: { contentUri: `https://foliwake.invalid/${objectId}` } };
  ctx.inlineObjects[objectId] = { objectId, inlineObjectProperties: { embeddedObject } };
  return { inlineObjectElement: { inlineObjectId: objectId } };
}

/** The runs of phrasing content; `allowLinks`: false inside blocks (block fields hold no links). */
export function runsOf(ctx: InlineContext, nodes: readonly PhrasingContent[], allowLinks: boolean, style: DocsRunStyle = {}): DocsRun[] {
  return nodes.flatMap((node) => runsOfNode(ctx, node, allowLinks, style));
}

/** A link as the document holds it: an address as it is, a root path under the site's address. */
function linkOf(ctx: InlineContext, url: string, node: Nodes): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('#')) return url;
  if (url.startsWith('/') && !url.startsWith('//') && ctx.siteUrl) return `${ctx.siteUrl.replace(/\/+$/, '')}${url}`;
  const why = url.startsWith('/') ? 'a link to a page of the site needs the site address (--site-url)' : 'a relative link cannot be written in Google Docs';
  ctx.problems.push(`${lineOf(node)}: ${why}: ${url}`);
  return url;
}

function runsOfNode(ctx: InlineContext, node: PhrasingContent, allowLinks: boolean, style: DocsRunStyle): DocsRun[] {
  switch (node.type) {
    case 'text':
      return node.value === '' ? [] : [textRun(node.value.replace(/\n/g, ' '), style)];
    case 'strong':
      return runsOf(ctx, node.children, allowLinks, { ...style, bold: true });
    case 'emphasis':
      return runsOf(ctx, node.children, allowLinks, { ...style, italic: true });
    case 'inlineCode':
      return [textRun(node.value, { ...style, code: true })];
    case 'break':
      return [textRun('\u000b', style)];
    case 'image':
      return [imageRun(ctx, node)];
    case 'link':
      if (allowLinks) return runsOf(ctx, node.children, allowLinks, { ...style, link: linkOf(ctx, node.url, node) });
      ctx.problems.push(`${lineOf(node)}: a link inside a block (block fields hold no links)`);
      return runsOf(ctx, node.children, allowLinks, style);
    default:
      ctx.problems.push(`${lineOf(node)}: inline ${node.type} cannot be written in Google Docs`);
      return [];
  }
}
