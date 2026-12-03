// The addresses of an author's view on a site's preview host:
//   /_foliwake/view/<document>                 the page of a source document
//   /_foliwake/view/<document>/media/<handle>  one of its images, while the view is fresh
// Shared by core (the image URLs it writes into the page) and the server (the routes it answers).

export const VIEW_PREFIX = '/_foliwake/view/';

/** The view of a document. */
export const viewPath = (document: string): string => `${VIEW_PREFIX}${encodeURIComponent(document)}`;

/** An image of a document's view. */
export const viewImagePath = (document: string, handle: string): string =>
  `${viewPath(document)}/media/${encodeURIComponent(handle)}`;

/** What a path under VIEW_PREFIX names, or null when it is not a view address. */
export function parseViewPath(pathname: string): { document: string; handle: string | null } | null {
  const match = /^\/_foliwake\/view\/([A-Za-z0-9_-]{10,200})(?:\/media\/([^/]{1,600}))?\/?$/.exec(pathname);
  if (!match) return null;
  let handle: string | null = null;
  if (match[2] !== undefined) {
    try {
      handle = decodeURIComponent(match[2]);
    } catch {
      return null;
    }
  }
  return { document: match[1] as string, handle };
}
