// The media an article body embeds (<drupal-media> items and uploaded image files), fetched in their
// current state before the body is converted. Each resolved embed carries the media handle readMedia
// checks again, the file it is and the media item's raw alt text (for `observed`).
import type { OperationContext } from 'foliwake/plugin-api';

import { collectEmbeds, type EmbedKey, type EmbedTarget, type HtmlNode } from './convert-temporary.js';
import { maybeDocument } from './documents.js';
import { checkOperation, isRecord } from './http.js';
import { imageOfFile, imageOfMedia, includedOf, type ImageOrError } from './members.js';
import type { Language } from './settings.js';
import { apiBase, type Site } from './site.js';

export type ArticleEmbed = EmbedTarget & { handle?: string; fileUuid?: string; altRaw?: string | null };

const unsupported = (message: string): ArticleEmbed => ({ ok: false, code: 'DRUPAL_MEDIA_UNSUPPORTED', message });

/** The embed of a read image (`altRaw`: what `observed` records for it). */
function embedOfImage(image: ImageOrError, altRaw: string | null): ArticleEmbed {
  if ('error' in image) return unsupported(image.error);
  return { ok: true, name: image.name, alt: image.alt, handle: image.handle, fileUuid: image.fileUuid, altRaw };
}

/** An embedded image media item (with its file included). */
async function mediaEmbed(site: Site, op: OperationContext, lang: Language, uuid: string): Promise<ArticleEmbed> {
  const url = `${apiBase(site, lang)}/media/image/${uuid}?${new URLSearchParams({ include: 'field_media_image' })}`;
  const media = await maybeDocument(site, op, url, `embedded media ${uuid}`);
  if (media === null || !isRecord(media.data)) {
    return unsupported(
      `the embedded media item ${uuid} is not a readable image media item (deleted, unpublished or another media type)`,
    );
  }
  const image = imageOfMedia(media.data, includedOf(media), lang, null);
  return embedOfImage(image, 'error' in image ? null : image.altRaw);
}

/** An uploaded image file embedded with <img> (its alt text is in the body). */
async function fileEmbed(site: Site, op: OperationContext, lang: Language, uuid: string): Promise<ArticleEmbed> {
  const file = await maybeDocument(site, op, `${apiBase(site, lang)}/file/file/${uuid}`, `embedded file ${uuid}`);
  if (file === null || !isRecord(file.data)) {
    return unsupported(`the embedded image file ${uuid} does not exist or is not readable`);
  }
  return embedOfImage(imageOfFile(file.data, lang, '', null), null);
}

/** One embed in its current state. */
const embedOf = (site: Site, op: OperationContext, lang: Language, key: EmbedKey): Promise<ArticleEmbed> =>
  key.kind === 'media' ? mediaEmbed(site, op, lang, key.uuid) : fileEmbed(site, op, lang, key.uuid);

/** `<kind>:<uuid>` → the embed, for every embed of the body (fetched in document order). */
export async function fetchEmbeds(
  site: Site,
  op: OperationContext,
  lang: Language,
  body: HtmlNode[],
): Promise<Map<string, ArticleEmbed>> {
  const embeds = new Map<string, ArticleEmbed>();
  for (const key of collectEmbeds(body)) {
    checkOperation(op);
    embeds.set(`${key.kind}:${key.uuid}`, await embedOf(site, op, lang, key));
  }
  return embeds;
}
