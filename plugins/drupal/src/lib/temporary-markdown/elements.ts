// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// The supported subset of `basic_html` by element: inline and block elements, heading levels, and why
// a common element outside the subset is not supported (the reason text of its diagnostic).

export const HEADINGS: Record<string, number> = { h2: 2, h3: 3, h4: 4 };
export const INLINE = new Set(['strong', 'em', 'a', 'br', 'img']);
export const BLOCK = new Set(['p', 'h2', 'h3', 'h4', 'ul', 'ol', 'blockquote', 'drupal-media']);

/** ASCII whitespace (HTML collapses it; other Unicode spaces are content). */
export const ASCII_WS = /[ \t\n\r\f]+/g;

/** Why an element is not supported (reason text for the diagnostic). */
export const REASONS: Record<string, string> = {
  h1: 'the page title is the only level-1 heading; use Heading 2–4 in the body',
  h5: 'only Heading 2–4 are supported in the body',
  h6: 'only Heading 2–4 are supported in the body',
  table: 'tables have no Foliwake Markdown form',
  iframe: 'embedded frames are not published',
  script: 'scripts are never published',
  style: 'styles are never published',
  hr: 'horizontal lines are not part of the supported subset',
  code: 'inline code is not part of the supported subset',
  pre: 'preformatted blocks are not part of the supported subset',
  b: 'use Bold (strong) instead',
  i: 'use Italic (em) instead',
  u: 'underline has no Foliwake Markdown form',
  s: 'strikethrough has no Foliwake Markdown form',
  sub: 'subscript has no Foliwake Markdown form',
  sup: 'superscript has no Foliwake Markdown form',
  span: 'inline styling has no Foliwake Markdown form',
  div: 'layout containers have no Foliwake Markdown form',
  figure: 'figures and captions are not part of the supported subset',
  cite: 'citations are not part of the supported subset',
  dl: 'definition lists are not part of the supported subset',
  'drupal-entity': 'only media embeds (<drupal-media>) are supported',
};

/** The reason an element outside the subset is not supported. */
export const reasonOf = (name: string): string => REASONS[name] ?? 'it is not part of the supported subset';
