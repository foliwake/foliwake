// A Google Docs document of a Drive folder (`docs: read`) → Foliwake Markdown in the blocks-v3 dialect: the
// front matter a folder page has (the title and, from the Subtitle, the description; the page ID and path come
// from the engine and the source's path rules), slides at each Heading 2 and block tables written as `:::`
// blocks against the site's block definitions (ReadPageRequest.blocks). The conversion is the google-docs
// connector's (`@foliwake/google-docs/blocks`). Pure: no I/O.
import { convertDocument } from '@foliwake/google-docs/blocks';
import type { SourceBlock } from 'foliwake/plugin-api';

export type DocInput = {
  documentId: string;
  tabId: string | null;
  /** the Docs API `documentTab` (body, inlineObjects, lists, …) */
  tab: any;
  /** the title when the document has no Title or Heading 1 paragraph */
  fallbackTitle: string;
  /** inline object ID → the media name of its image */
  images: ReadonlyMap<string, { name: string }>;
  /** the live code's block definitions */
  blocks: readonly SourceBlock[] | null;
  /** the site's default dialect */
  authoringDefault: string | null;
  /** the site's own hosts: a link to one of them is kept as a root path */
  siteHosts?: readonly string[];
};

export type DocOutput = ReturnType<typeof convertDocument>;

/** The Markdown of one document tab. */
export function convertDoc(input: DocInput): DocOutput {
  return convertDocument(input);
}
