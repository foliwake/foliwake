// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// Plain text and URLs made safe for Foliwake Markdown (CommonMark): inline escapes, escapes at the
// start of a line, and link destinations in angle brackets.

/**
 * Escapes plain text for Markdown inline content: character references,
 * emphasis, code spans, links and images, raw HTML/autolinks and heading
 * markers are neutralized with backslashes (CommonMark has no tables or
 * strikethrough; `!` cannot start an image once `[` is escaped).
 */
export function escapeInline(text: string): string {
  return text.replace(/[\\`*_[\]<&#]/g, (c) => `\\${c}`);
}

/**
 * Escapes (already inline-escaped) text that starts a line so that it cannot
 * open a block: an ordered-list number, a bullet, a setext underline, a
 * quotation or a tilde fence.
 */
export function escapeLineStart(text: string): string {
  const ordered = /^(\d{1,9})([.)])/.exec(text);
  if (ordered) return `${ordered[1]}\\${ordered[2]}${text.slice(ordered[0].length)}`;
  if (/^[-+=>~]/.test(text)) return `\\${text}`;
  return text;
}

/** `%XX` of a character (upper-case hex). */
const percentEncoded = (c: string): string => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;

/** A link destination in angle brackets (spaces allowed; <, > and \ percent-encoded). */
export function destination(url: string): string {
  return `<${url.replace(/[<>\\\n\r]/g, percentEncoded)}>`;
}
