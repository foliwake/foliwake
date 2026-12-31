// The last sentence of a refusal that says something against a file as one of its format, and nothing against it as a
// download (catalog-files.ts): how a client of the API uploads it so. A screen that offers a button for it takes the
// sentence off again. Nothing here may import from Node.
const OPENING = 'To keep the file as it is, only to be downloaded,';

/** How a file of any content is kept, which one of this extension can be too. */
export const wayOutOf = (extension: string): string =>
  `${OPENING} upload it with the extension "fwdl" and name it with ` +
  `ext "fwdl" and original "${extension.slice(1)}".`;

/** A refusal without its way out; null when it names none. */
export function withoutWayOut(message: string): string | null {
  const at = message.indexOf(OPENING);
  return at === -1 ? null : message.slice(0, at).trimEnd();
}
