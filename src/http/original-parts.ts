// What a request for the file of a version is answered with, before the store is asked for a byte: the whole file, one
// range of it, or that there is no such range (docs/contracts/media-catalog.md §8). The headers are those of files
// that are only downloaded, for every kind. A player gets the type of a recording or a video in their place, and
// nothing else; an element gets the files it is made for.
import type { IncomingMessage } from 'node:http';

import { downloadOnlyHeaders } from '@foliwake/release-formats/download-only';
import { contentRangeOf, resolveByteRange } from '@foliwake/versioned-repository/store';

import type { ByteSpan } from '../catalog/index.js';
import { refusal } from '../core/errors.js';
import type { OriginalFile } from '../core/media/original.js';
import { askedRange } from '../shared/asked-range.js';
import type { PlayerElement } from './player-request.js';
import { SECURITY_HEADERS } from './wire.js';

/** The method and headers of the request. */
export type OriginalAsking = Pick<IncomingMessage, 'method' | 'headers'>;

type DescribedFile = Pick<OriginalFile, 'name' | 'bytes' | 'etag' | 'playedAs'>;

export interface OriginalAnswer {
  status: 200 | 206 | 416;
  headers: Record<string, string>;
  /** The part to send; null for the whole file. */
  span: ByteSpan | null;
}

/** What plays the file: an element, `any` when it is not said which; null when nothing does. */
export type Player = PlayerElement | 'any' | null;

const UNPLAYED: Readonly<Record<PlayerElement | 'any', string>> = {
  audio: 'Only a recording can be played here.',
  video: 'Only a video can be played here.',
  any: 'Only a recording or a video can be played.',
};

/** The type a player is told; null for any other request, which gets a file to save. */
function typeForPlayer({ playedAs }: DescribedFile, player: Player): string | null {
  if (player === null) return null;
  const isItsOwn = playedAs !== null && (player === 'any' || playedAs.startsWith(`${player}/`));
  if (!isItsOwn) throw refusal('MEDIA_KIND_UNSUPPORTED', 'refused', UNPLAYED[player]);
  return playedAs;
}

export function originalAnswerOf(file: DescribedFile, asking: OriginalAsking, player: Player): OriginalAnswer {
  const { name, bytes: size, etag } = file;
  const type = typeForPlayer(file, player);
  const headersWith = (own: Record<string, string>) => ({
    ...downloadOnlyHeaders({ ...SECURITY_HEADERS, 'Accept-Ranges': 'bytes', ...own }, name),
    ...(type === null ? {} : { 'Content-Type': type }),
  });
  const asked = resolveByteRange(askedRange({ method: asking.method, headers: asking.headers }, etag), size);
  if (asked.kind === 'unsatisfiable') {
    const headers = headersWith({ 'Content-Range': `bytes */${size}`, 'Content-Length': '0' });
    return { status: 416, headers, span: null };
  }
  if (asked.kind === 'whole') {
    return { status: 200, headers: headersWith({ ETag: etag, 'Content-Length': String(size) }), span: null };
  }
  const { start, end } = asked;
  const part = { 'Content-Range': contentRangeOf(start, end, size), 'Content-Length': String(end - start + 1) };
  return { status: 206, headers: headersWith({ ETag: etag, ...part }), span: { start, end } };
}
