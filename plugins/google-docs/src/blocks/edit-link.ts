// Sidekick's edit link in a block's caption: the caption is read as its text, the link annotation ignored,
// without the trailing «✎». Only a link to the Sidekick edit address counts (https, its host on the default
// port, its path); a caption with any other link reads as before (see captionText).
import { plainText } from './doc-model.js';

/** The host and path of Sidekick's edit address: `https://sidekick.foliwake.org/edit?doc=…&block=…`. */
export const EDIT_LINK_HOST = 'sidekick.foliwake.org';
export const EDIT_LINK_PATH = '/edit';

/** Whether a URL is Sidekick's edit address (any query). */
export function isEditLink(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  const parsed = parsedUrl(url);
  if (parsed === null) return false;
  // `host`, not `hostname`: another port is another address (the parser drops the default 443 and lowercases).
  const sameHost = parsed.host === EDIT_LINK_HOST;
  return parsed.protocol === 'https:' && sameHost && parsed.pathname === EDIT_LINK_PATH;
}

function parsedUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** Whether a paragraph element is a text run linked to the edit address. */
const isEditLinkRun = (element: any): boolean => isEditLink(element?.textRun?.textStyle?.link?.url);

/** Sidekick's mark at the end of a linked caption, with the whitespace before it. */
const TRAILING_MARK = /\s*✎$/;

/** A run's text. */
const runText = (element: any): string =>
  typeof element?.textRun?.content === 'string' ? element.textRun.content : '';

/** The run that holds the caption's last visible character, if any. */
function lastWritten(elements: any[]): any {
  return [...elements].reverse().find((element) => runText(element).trim() !== '') ?? null;
}

/** Whether a run links somewhere else than the edit address. */
const otherLink = (element: any): boolean => Boolean(element?.textRun?.textStyle?.link) && !isEditLinkRun(element);

/**
 * The plain text of a caption paragraph as the block is named by it: when the caption holds an edit link, its text
 * with the link annotation ignored and a trailing «✎» dropped (`Вопрос (directions) ✎` → `Вопрос (directions)`),
 * unless that «✎» is the text of another link; else its plain text, as before.
 *
 * The Sidekick browser extension links the caption (the first row of a block table or form) to its edit address
 * and ends it with «✎» (`Вопрос (directions) ✎`, all one link; documents linked before 27 November 2026 have the
 * link on the «✎» alone). A click on it in Google Docs opens that block's form in the extension. The link carries
 * no content. A caption with any other link reads as before: its link text is caption text, so the block is not
 * found, an error.
 */
export function captionText(paragraph: any): string {
  const text = plainText(paragraph);
  const elements: any[] = Array.isArray(paragraph?.elements) ? paragraph.elements : [];
  if (!elements.some(isEditLinkRun) || otherLink(lastWritten(elements))) return text;
  return text.replace(TRAILING_MARK, '');
}
