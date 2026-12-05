// The engine's own HTML pages (sign-in, device approval): one document around a page's body, and the
// policy every such page is sent with. No script: plain forms, inline styles, the inline mark and favicon,
// and the two faces from this server (./page-assets.ts). Nothing else is loaded, from here or elsewhere.
import { FAVICON_LINK } from './favicon.js';
import { pageMarks } from './page-assets.js';
import { plainPageStyle } from './plain-page-style.js';

export const PLAIN_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'self'; form-action 'self'; " +
  "frame-ancestors 'none'";

const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The plant mark and the name above a page's title; the mark follows the system's light or dark. */
function brand(): string {
  const { light, dark } = pageMarks();
  return (
    `<p class="brand"><picture><source srcset="${dark}" media="(prefers-color-scheme: dark)">` +
    `<img src="${light}" alt="" width="22" height="31"></picture>Foliwake</p>`
  );
}

/** A whole page: `title` is text (escaped here), `body` is HTML its caller escaped. */
export function plainPage(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · Foliwake</title>${FAVICON_LINK}
${plainPageStyle()}</head><body><main>${brand()}${body}</main></body></html>`;
}
