// An SVG as a format of the `image` kind: its first bytes refuse what is no text of the one encoding, and the whole
// file is read on a check thread, since a hostile one takes longer than an ordinary one.
import type { ByteReader } from '../byte-reader.js';
import type { ByteSource } from '../byte-source.js';
import type { FileCheck, FileFormat } from '../kinds.js';
import { SVG_MAX_BYTES } from '../limits.js';
import { encodingProblem } from './decode.js';
import { readSvg, svgSizeProblem } from './read-svg.js';
import { SvgRefusal } from './refusal.js';

const HEAD_BYTES = 4;
const FIX = 'Export it as plain SVG, without scripts, animations and addresses of other files, or as PNG.';

/** The refusal of a file; any other error is no fault of the file and is thrown on. */
function refusal(error: unknown, label: string): FileCheck {
  if (!(error instanceof SvgRefusal)) throw error;
  const code = error.kind === 'too-large' ? 'CONTENT_DATA_TOO_LARGE' : 'CONTENT_DATA_INVALID';
  return { ok: false, code, message: `${label} cannot be a picture: ${error.message}.`, fix: FIX };
}

function judged(label: string, check: () => FileCheck): FileCheck {
  try {
    return check();
  } catch (error) {
    return refusal(error, label);
  }
}

const checkHead = (read: ByteReader, label: string): FileCheck =>
  judged(label, () => {
    const tooLarge = svgSizeProblem(read.size);
    if (tooLarge !== null) throw new SvgRefusal(tooLarge, null, 'too-large');
    const problem = encodingProblem(read.read(0, HEAD_BYTES));
    if (problem !== null) throw new SvgRefusal(problem);
    return { ok: true };
  });

/** The head check, which comes first, has bounded the size. */
async function checkWhole(source: ByteSource, label: string): Promise<FileCheck> {
  const bytes = Buffer.alloc(source.size);
  await source.readInto(0, bytes);
  return judged(label, () => ({ ok: true, facts: { image: { ...readSvg(bytes), frames: 1 } } }));
}

export const svgFormat: FileFormat = Object.freeze({
  ext: '.svg',
  contentType: 'image/svg+xml',
  maxBytes: SVG_MAX_BYTES,
  validate: 'stream',
  headBytes: HEAD_BYTES,
  check: checkHead,
  checkWhole,
});
