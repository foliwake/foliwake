// The `audio` kind: MP3 narration a page links like a data file (`[Listen](./audio/neman.mp3)`), at most 20 MB,
// served as `audio/mpeg`. Its check is the file signature only (an ID3 tag or an MPEG audio frame); the engine does
// not decode audio.
import type { FileCheck, FileKind } from './kinds.js';
import { AUDIO_MAX_BYTES } from './limits.js';

function isMp3(bytes: Uint8Array): boolean {
  const id3 = bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
  const frameSync = bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0;
  return id3 || frameSync;
}

function checkMp3(bytes: Uint8Array, label: string): FileCheck {
  if (isMp3(bytes)) return { ok: true };
  const fix = 'Export the narration as MP3 again; the file is damaged or is another format renamed to .mp3.';
  return { ok: false, code: 'CONTENT_DATA_INVALID', message: `${label} is not an MP3 file.`, fix };
}

export const audioKind: FileKind = {
  id: 'audio',
  extensions: ['.mp3'],
  maxBytes: AUDIO_MAX_BYTES,
  availability: 'always',
  noun: 'an MP3 file',
  tooLargeFix: 'Export it at a lower bit rate (for speech 64 kbit/s is enough), or split the chapter.',
  validate: checkMp3,
};
