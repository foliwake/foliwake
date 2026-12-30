// The alternative text of an image written in Markdown (content-components.md §5.2): a description, the
// author's word that the picture is decorative, or nothing. The word is a space between the brackets,
// `![ ](picture.jpg)`: any Markdown tool shows it as a picture without a description, and nobody leaves it
// there by forgetting. Component YAML has its own form, `alt: ""`, and is never read here.

/** What CONTENT_IMAGE_ALT_MISSING says. */
export const ALT_MISSING = Object.freeze({
  message: 'The image has no alt text; it is rendered with alt="".',
  fix:
    'Describe the image: `![what the image shows](…)`. ' +
    'If it is only decorative, put a space between the brackets: `![ ](…)`.',
});

/** One or more ordinary spaces and nothing else; a tab, a line break or a non-breaking space says nothing. */
const DECORATIVE = /^ +$/;

export interface MarkdownAlt {
  /** The `alt` of the page: empty for a decorative picture and for a missing description. */
  text: string;
  missing: boolean;
  /** How to add a missing description, where it is not only the page that can have one; absent: ALT_MISSING.fix. */
  fix?: string;
}

export function markdownAlt(alt: string | null | undefined): MarkdownAlt {
  const written = alt ?? '';
  const blank = written.trim() === '';
  return { text: blank ? '' : written, missing: blank && !DECORATIVE.test(written) };
}

/** The alternative text of a component's YAML, as written: `alt: ""` says that the picture is decorative. */
export const yamlAlt = (alt: string): MarkdownAlt => ({ text: alt, missing: false });

/** Whether the author said that the picture is decorative. Asked of what was written, not of what the page shows. */
export const isDecorative = ({ text, missing }: MarkdownAlt): boolean => text === '' && !missing;
