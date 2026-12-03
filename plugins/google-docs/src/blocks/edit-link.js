// Sidekick's edit link in a block's caption. The Sidekick browser extension links the caption (the first row of a
// block table or form) to its edit address and ends it with «✎» (`Вопрос (directions) ✎`, all one link; documents
// linked before 27 November 2026 have the link on the «✎» alone). A click on it in Google Docs opens that block's
// form in the extension. The link carries no content: the caption is read as its text, the link annotation
// ignored, without the trailing «✎». Only a link to the Sidekick edit address counts (https, its host on the default
// port, its path); a caption with any other link reads as before (its link text is caption text: the block is not
// found, an error).
import { plainText } from './doc-model.js';

/** The host and path of Sidekick's edit address: `https://sidekick.foliwake.org/edit?doc=…&block=…`. */
export const EDIT_LINK_HOST = 'sidekick.foliwake.org';
export const EDIT_LINK_PATH = '/edit';

/** Whether a URL is Sidekick's edit address (any query). @param {unknown} url */
export function isEditLink(url) {
  if (typeof url !== 'string') return false;
  const parsed = parsedUrl(url);
  if (parsed === null) return false;
  // `host`, not `hostname`: another port is another address (the parser drops the default 443 and lowercases).
  const sameHost = parsed.host === EDIT_LINK_HOST;
  return parsed.protocol === 'https:' && sameHost && parsed.pathname === EDIT_LINK_PATH;
}

/** @param {string} url @returns {URL | null} */
function parsedUrl(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** Whether a paragraph element is a text run linked to the edit address. @param {any} element */
const isEditLinkRun = (element) => isEditLink(element?.textRun?.textStyle?.link?.url);

/** Sidekick's mark at the end of a linked caption, with the whitespace before it. */
const TRAILING_MARK = /\s*✎$/;

/** A run's text. @param {any} element @returns {string} */
const runText = (element) => (typeof element?.textRun?.content === 'string' ? element.textRun.content : '');

/** The run that holds the caption's last visible character, if any. @param {any[]} elements */
function lastWritten(elements) {
  return [...elements].reverse().find((element) => runText(element).trim() !== '') ?? null;
}

/** Whether a run links somewhere else than the edit address. @param {any} element */
const otherLink = (element) => Boolean(element?.textRun?.textStyle?.link) && !isEditLinkRun(element);

/**
 * The plain text of a caption paragraph as the block is named by it: when the caption holds an edit link, its text
 * with the link annotation ignored and a trailing «✎» dropped (`Вопрос (directions) ✎` → `Вопрос (directions)`),
 * unless that «✎» is the text of another link; else its plain text, as before.
 * @param {any} paragraph
 */
export function captionText(paragraph) {
  const text = plainText(paragraph);
  const elements = Array.isArray(paragraph?.elements) ? paragraph.elements : [];
  if (!elements.some(isEditLinkRun) || otherLink(lastWritten(elements))) return text;
  return text.replace(TRAILING_MARK, '');
}
