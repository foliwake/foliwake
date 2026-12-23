// The `audio` kind: MP3 narration a page links like a data file (`[Listen](./audio/neman.mp3)`), 20 MB by
// default, served as `audio/mpeg` with byte ranges. Its check reads the first bytes only (an ID3 tag or an MPEG
// audio frame), so a large file is checked without reading it; the engine does not decode audio.
import type { ByteReader } from './byte-reader.js';
import { dataFormat, deliveryOf } from './formats.js';
import type { FileCheck, FileKind } from './kinds.js';
import { AUDIO_CEILING_BYTES, AUDIO_MAX_BYTES } from './limits.js';

/** The bytes the MP3 check reads: an ID3 tag or a frame sync starts the file. */
const MP3_HEAD_BYTES = 3;

function isMp3(head: Uint8Array): boolean {
  const id3 = head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33;
  const frameSync = head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0;
  return id3 || frameSync;
}

function checkMp3(read: ByteReader, label: string): FileCheck {
  if (isMp3(read.read(0, MP3_HEAD_BYTES))) return { ok: true };
  const fix = 'Export the narration as MP3 again; the file is damaged or is another format renamed to .mp3.';
  return { ok: false, code: 'CONTENT_DATA_INVALID', message: `${label} is not an MP3 file.`, fix };
}

export const audioKind: FileKind = {
  id: 'audio',
  formats: [dataFormat({ ext: '.mp3', validate: 'head', headBytes: MP3_HEAD_BYTES, check: checkMp3 })],
  maxBytes: AUDIO_MAX_BYTES,
  ceilingBytes: AUDIO_CEILING_BYTES,
  availability: 'always',
  keyClass: 'media',
  delivery: deliveryOf('.mp3'),
  noun: 'an MP3 file',
  tooLargeFix: 'Export it at a lower bit rate (for speech 64 kbit/s is enough), or split the chapter.',
};
