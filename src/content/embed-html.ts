// The HTML of an `embed` component (content-components.md §4.9): a link to the video on its service, which the
// frontend's embed.js replaces with the player when the reader asks for it. Until then the page makes no request
// to the service. The player address comes from release-formats embeds.ts, never from the author's text.
import type { Element, ElementContent, Properties } from 'hast';
import { type Embed, parseEmbedUrl } from '@foliwake/release-formats/embeds';

import type { DescribedImage } from '../media/index.js';
import type { EmbedFencePayload, EmbedRatio } from './component-payloads.js';
import { BLOCK_ROOT_TAG, imageProperties } from './render.js';
import type { PageResult } from './page.js';

/** The shape of a player without `ratio`. */
export const DEFAULT_EMBED_RATIO: EmbedRatio = '16/9';

const element = (tagName: string, properties: Properties, children: ElementContent[]): Element => ({
  type: 'element',
  tagName,
  properties,
  children,
});

/** The embed of a validated payload; the cross-check already refused an address that is not one. */
export function embedOf(value: EmbedFencePayload): Embed {
  const parsed = parseEmbedUrl(value.url);
  if (!parsed.ok) throw new Error('Generator bug: an embed address that failed its check reached the renderer');
  return parsed.embed;
}

/** Records the player origin of an embed on its page (entry `metadata.embed_origins`): sorted, each once. */
export function noteEmbedOrigin(result: PageResult, embed: Embed): void {
  const origins = new Set([...(result.embedOrigins ?? []), embed.frameOrigin]);
  result.embedOrigins = [...origins].sort();
}

function rootProperties(embed: Embed, ratio: EmbedRatio): Properties {
  return {
    dataComponent: 'embed',
    className: ['embed'],
    dataProvider: embed.provider,
    dataRatio: ratio,
    dataEmbedSrc: embed.src,
  };
}

// A poster loads from the page's own host only: no request may reach another host before the reader asks.
// `src` is always the engine's `/media/…`; `srcset` candidates of an image CDN (`media.resize: "cdn"`) are
// dropped, and with them `srcset` and `sizes` when none is left.
function posterProperties(poster: DescribedImage): Properties {
  const ownHost = poster.srcset.filter((variant) => /^\/(?!\/)/.test(variant.url));
  const properties = imageProperties({ ...poster, srcset: ownHost }, '', 'poster');
  if (ownHost.length === 0) {
    delete properties.srcSet;
    delete properties.sizes;
  }
  return properties;
}

// The poster is decorative: the title next to it names the link.
function linkChildren(value: EmbedFencePayload, poster: DescribedImage | undefined): Element[] {
  const title = element('span', { dataField: 'title' }, [{ type: 'text', value: value.title }]);
  if (poster === undefined) return [title];
  return [element('img', posterProperties(poster), []), title];
}

/** The embed root: `<div data-component="embed">` with the link to the video. `poster`: the described image. */
export function embedHast(value: EmbedFencePayload, poster: DescribedImage | undefined): Element {
  if ((value.poster === undefined) !== (poster === undefined)) {
    throw new Error('Generator bug: an embed poster without its media description reached the renderer');
  }
  const embed = embedOf(value);
  const link = element('a', { dataField: 'url', href: embed.href }, linkChildren(value, poster));
  const newline = { type: 'text', value: '\n' } as const;
  return element(BLOCK_ROOT_TAG, rootProperties(embed, value.ratio ?? DEFAULT_EMBED_RATIO), [newline, link, newline]);
}
