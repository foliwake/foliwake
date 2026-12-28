// The structure of an MP4 file, checked by the headers of its boxes alone: what a video is held to (video.ts). Nothing
// is decoded and no payload is read but the type of each track, so this says that a file is a complete MP4 file with a
// video track, and not that a browser can play it.
//
// The bytes come from anybody. Every read is a header of at most 16 bytes or a handler of 12, a box has to end inside
// the box around it, the depth is that of the one path `moov/trak/mdia/hdlr`, and all boxes of a file count against one
// bound, so neither sizes that lie nor millions of empty boxes make the check long.
import type { ByteSource } from './byte-source.js';
import { type BoxHeader, boxHeaderAt, ftypBrands } from './iso-boxes.js';

/** What the first bytes of the file are read for: the file type box, with room for some 60 brands. */
export const FTYP_MAX_BYTES = 256;

/** The most boxes looked at in one file: a film of ten hours in fragments of one second has fewer. */
export const MAX_BOXES = 100_000;

const HEADER_BYTES = 16;
const SHORT_HEADER_BYTES = 8;
/** Of a handler box: version and flags, a reserved field, then the type of the track. */
const HANDLER_BYTES = 12;
const VIDEO_TRACK = 'vide';

/** The brands of the MP4 family. A file names one of them as its own, or among those it is compatible with. */
const MP4_BRAND = /^(?:iso[m1-9a-c]|mp4[12]|avc1|dash|cmf[a-z0-9]|M4V[ HP])$/;

/** Why a file is no video that is taken; the message goes on from the name of the file. */
export class NotAVideo extends Error {}

const fail = (problem: string): never => {
  throw new NotAVideo(problem);
};

/** The file type box at the start of the file. `head`: its first bytes. */
export function checkFileType(head: Uint8Array, fileBytes: number): void {
  const header = boxHeaderAt(head, 0, fileBytes);
  if (header?.type !== 'ftyp') return fail('is not an MP4 file');
  if (header.size > FTYP_MAX_BYTES) return fail('begins with a file type that is too long');
  const brands = ftypBrands(head, 0, header);
  if (!brands?.some((brand) => MP4_BRAND.test(brand))) return fail('is of another format than MP4');
}

/** A place in the file, from `start` up to `end`. */
interface Span {
  start: number;
  end: number;
}

interface Box extends Span {
  type: string;
  payload: number;
}

class BoxReader {
  private seen = 0;

  constructor(private readonly source: ByteSource) {}

  async bytesAt(offset: number, length: number): Promise<Uint8Array> {
    const bytes = new Uint8Array(length);
    await this.source.readInto(offset, bytes);
    return bytes;
  }

  private count(): void {
    this.seen += 1;
    if (this.seen > MAX_BOXES) fail(`has more than ${MAX_BOXES} boxes`);
  }

  /** The header at `start` of a box that ends by `end`. Only a box of the file itself may leave its size open. */
  private async headerAt({ start, end }: Span, isInside: boolean): Promise<BoxHeader> {
    const room = end - start;
    if (room < SHORT_HEADER_BYTES) return fail('is cut off or damaged: a box has no room for its header');
    const bytes = await this.bytesAt(start, Math.min(HEADER_BYTES, room));
    const isOpen = bytes.subarray(0, 4).every((byte) => byte === 0);
    if (isOpen && isInside) return fail('is damaged: a box inside another one has no size');
    return boxHeaderAt(bytes, 0, room) ?? fail('is cut off or damaged: a box is longer than what is there');
  }

  /** The boxes of a span one after another; together they fill it. `isInside`: the span is that of a box. */
  async *boxesIn({ start, end }: Span, isInside: boolean): AsyncGenerator<Box> {
    let at = start;
    while (at < end) {
      this.count();
      const { type, size, headerBytes } = await this.headerAt({ start: at, end }, isInside);
      yield { type, start: at, end: at + size, payload: at + headerBytes };
      at += size;
    }
  }

  /** The boxes of one type directly inside a box. */
  async *childrenOf({ payload, end }: Box, type: string): AsyncGenerator<Box> {
    for await (const child of this.boxesIn({ start: payload, end }, true)) if (child.type === type) yield child;
  }

  async isVideoHandler({ payload, end }: Box): Promise<boolean> {
    if (end - payload < HANDLER_BYTES) return fail('is damaged: a track does not say what it holds');
    const handler = await this.bytesAt(payload, HANDLER_BYTES);
    return Buffer.from(handler.subarray(8)).toString('latin1') === VIDEO_TRACK;
  }

  async hasVideoTrack(movie: Box): Promise<boolean> {
    let isFound = false;
    for await (const track of this.childrenOf(movie, 'trak')) {
      for await (const media of this.childrenOf(track, 'mdia')) {
        for await (const handler of this.childrenOf(media, 'hdlr')) isFound ||= await this.isVideoHandler(handler);
      }
    }
    return isFound;
  }
}

/** Throws NotAVideo unless the boxes fill the file to its last byte and its one index names a video track. */
export async function checkBoxes(source: ByteSource): Promise<void> {
  const reader = new BoxReader(source);
  let movies = 0;
  let hasVideo = false;
  for await (const box of reader.boxesIn({ start: 0, end: source.size }, false)) {
    if (box.type !== 'moov') continue;
    movies += 1;
    hasVideo ||= await reader.hasVideoTrack(box);
  }
  if (movies === 0) fail('has no index (moov): it is not complete');
  if (movies > 1) fail('has more than one index (moov)');
  if (!hasVideo) fail('has no video track');
}
