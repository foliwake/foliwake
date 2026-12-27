// Files that are only downloaded (docs/contracts/media-catalog.md §8.1), at the dev servers: neither sends one. An
// address names such a file exactly when an origin takes it for one, so no other address changes its answer.
import { assetKeyOf } from '@foliwake/origin/asset-urls';
import { isDownloadOnly } from '@foliwake/release-formats/download-only';

/** Whether a path, as it was sent, is the address of such a file: `/media/<sha256>.fwdl`, under an asset prefix too. */
export function isDownloadAddress(rawPath: string): boolean {
  const key = assetKeyOf(rawPath);
  return key !== null && isDownloadOnly(key);
}
