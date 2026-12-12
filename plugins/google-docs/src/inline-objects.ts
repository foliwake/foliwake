// The inline objects of a Docs tab: which ones its body references, and the image each one holds (or why
// it is not a supported image). Shared with session.ts, blocks/ and google-drive-markdown. Pure: no I/O.

/** The image an inline object holds, or why it is not a supported image. */
export type InlineImage = { ok: true; contentUri: string; alt: string } | { ok: false; why: string };

/**
 * Inline objects referenced by the tab body (top level and inside table
 * cells), in document order, without duplicates.
 */
export function referencedInlineObjects(tab: any): string[] {
  const ids: string[] = [];
  const visit = (content: any[]) => {
    for (const element of Array.isArray(content) ? content : []) {
      if (element?.paragraph) {
        for (const pe of element.paragraph.elements ?? []) {
          const id = pe?.inlineObjectElement?.inlineObjectId;
          if (typeof id === 'string' && !ids.includes(id)) ids.push(id);
        }
      } else if (element?.table) {
        for (const row of element.table.tableRows ?? []) {
          for (const cell of row?.tableCells ?? []) {
            visit(cell?.content);
          }
        }
      }
    }
  };
  visit(tab?.body?.content);
  return ids;
}

/** The image an inline object holds, or why it is not a supported image. */
export function inlineImage(tab: any, objectId: string): InlineImage {
  const embedded = tab?.inlineObjects?.[objectId]?.inlineObjectProperties?.embeddedObject;
  if (!embedded) return { ok: false, why: 'an inline object without content' };
  if (embedded.embeddedDrawingProperties) return { ok: false, why: 'a drawing' };
  if (embedded.linkedContentReference) return { ok: false, why: 'linked content (for example a Sheets chart)' };
  const uri = embedded.imageProperties?.contentUri;
  if (typeof uri !== 'string' || uri === '') return { ok: false, why: 'an image Google does not offer for download' };
  const alt = [embedded.description, embedded.title].find((v) => typeof v === 'string' && v.trim() !== '') ?? '';
  return { ok: true, contentUri: uri, alt: alt.replace(/\s+/g, ' ').trim() };
}
