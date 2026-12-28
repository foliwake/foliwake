// The type and the size of a picture inside a model, from its first bytes and before anything decodes it. The type is
// told by the bytes, not by what the file says of them.

export interface ImageFacts {
  type: 'image/png' | 'image/jpeg' | 'image/webp';
  width: number;
  height: number;
}

const viewOf = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const textAt = (bytes: Uint8Array, at: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(at, at + length));

const PNG_MAGIC = '\x89PNG\r\n\x1a\n';

function pngSize(bytes: Uint8Array): ImageFacts {
  const view = viewOf(bytes);
  return { type: 'image/png', width: view.getUint32(16), height: view.getUint32(20) };
}

/** The markers that state the size (SOF0 to SOF15), without the three of that range that mean something else. */
const statesSize = (marker: number): boolean =>
  marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);

function jpegSize(bytes: Uint8Array): ImageFacts | null {
  const view = viewOf(bytes);
  let at = 2;
  while (view.getUint8(at) === 0xff) {
    const marker = view.getUint8(at + 1);
    if (statesSize(marker)) {
      return { type: 'image/jpeg', height: view.getUint16(at + 5), width: view.getUint16(at + 7) };
    }
    const isFiller = marker === 0xff;
    at += isFiller ? 1 : 2 + view.getUint16(at + 2);
  }
  return null;
}

const uint24 = (view: DataView, at: number): number => view.getUint16(at, true) | (view.getUint8(at + 2) << 16);

function webpSize(bytes: Uint8Array): ImageFacts | null {
  const view = viewOf(bytes);
  const type = 'image/webp';
  switch (textAt(bytes, 12, 4)) {
    case 'VP8X':
      return { type, width: uint24(view, 24) + 1, height: uint24(view, 27) + 1 };
    case 'VP8L': {
      const sizes = view.getUint32(21, true);
      return { type, width: (sizes & 0x3fff) + 1, height: ((sizes >>> 14) & 0x3fff) + 1 };
    }
    case 'VP8 ':
      return { type, width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    default:
      return null;
  }
}

function readSize(bytes: Uint8Array): ImageFacts | null {
  if (textAt(bytes, 0, 8) === PNG_MAGIC) return pngSize(bytes);
  if (textAt(bytes, 0, 3) === '\xff\xd8\xff') return jpegSize(bytes);
  if (textAt(bytes, 0, 4) === 'RIFF' && textAt(bytes, 8, 4) === 'WEBP') return webpSize(bytes);
  return null;
}

/** Null for a picture of another type, or one that ends before its size. */
export function imageFacts(bytes: Uint8Array): ImageFacts | null {
  try {
    return readSize(bytes);
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}
