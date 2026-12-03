// A Google Docs document of a Drive folder (`docs: read`) → Foliwake Markdown in the blocks-v3 dialect: the
// front matter a folder page has (the title and, from the Subtitle, the description; the page ID and path come
// from the engine and the source's path rules), slides at each Heading 2 and block tables written as `:::`
// blocks against the site's block definitions (ReadPageRequest.blocks). The conversion is the google-docs
// connector's (`@foliwake/google-docs/blocks`). Pure: no I/O.
import { convertDocument } from '@foliwake/google-docs/blocks';

/**
 * @typedef {import('foliwake/plugin-api').SourceBlock} SourceBlock
 *
 * @typedef {object} DocInput
 * @property {string} documentId
 * @property {string | null} tabId
 * @property {any} tab  the Docs API `documentTab` (body, inlineObjects, lists, …)
 * @property {string} fallbackTitle  the title when the document has no Title or Heading 1 paragraph
 * @property {ReadonlyMap<string, { name: string }>} images  inline object ID → the media name of its image
 * @property {readonly SourceBlock[] | null} blocks  the live code's block definitions
 * @property {string | null} authoringDefault  the site's default dialect
 * @property {readonly string[]} [siteHosts]  the site's own hosts: a link to one of them is kept as a root path
 *
 * @typedef {ReturnType<typeof convertDocument>} DocOutput
 */

/**
 * The Markdown of one document tab.
 * @param {DocInput} input
 * @returns {DocOutput}
 */
export function convertDoc(input) {
  return convertDocument(input);
}
