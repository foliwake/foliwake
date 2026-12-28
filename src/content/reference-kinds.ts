// Which names a site may give a reference kind (references.ts): not those that begin an address of another meaning.
import { ALLOWED_LINK_SCHEMES } from '@foliwake/release-formats/constants';

import { ASSET_SCHEME } from './page-assets.js';
import { type ProblemText, TABLE_PROBLEMS } from './reference-messages.js';

/** A kind name (the file name `references/<kind>.json`); also the `kind:` of an inline reference. */
export const REFERENCE_KIND_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** Why a site cannot declare a kind of this name; null: it can. */
export function kindNameProblem(kind: string): ProblemText | null {
  if (!REFERENCE_KIND_PATTERN.test(kind)) return TABLE_PROBLEMS.kindInvalid(kind);
  if (ALLOWED_LINK_SCHEMES.includes(kind)) return TABLE_PROBLEMS.kindIsLinkScheme(kind);
  return `${kind}:` === ASSET_SCHEME ? TABLE_PROBLEMS.kindIsCatalog(kind) : null;
}
