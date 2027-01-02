// Why an SVG is no picture of Media: in words that follow "<file> cannot be a picture:", with the line where it is.

/** `invalid`: no SVG, or one with something a picture may not have. `too-large`: more than a browser should be asked. */
export type SvgRefusalKind = 'invalid' | 'too-large';

export class SvgRefusal extends Error {
  constructor(
    why: string,
    readonly line: number | null = null,
    readonly kind: SvgRefusalKind = 'invalid',
  ) {
    super(line === null ? why : `${why} (line ${line})`);
  }
}

const SHOWN_MAX = 60;

/** A piece of the file as a message quotes it: short, and on one line. */
export function quoted(text: string): string {
  const short = text.length > SHOWN_MAX ? `${text.slice(0, SHOWN_MAX)}…` : text;
  return JSON.stringify(short);
}
