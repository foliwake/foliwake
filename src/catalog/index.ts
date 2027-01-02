// The media catalog of one scope (docs/contracts/media-catalog.md, contract A): an append-only journal in the scope's
// store, committed by one conditional write of its root. The engine reaches it through `openSiteCatalog`, whose writes
// run under the site's state lease and binding check; the journal's own `openCatalog` is not exported here.
export { CatalogError, type CatalogErrorCode, type Submitted } from './errors.js';
export { FOUNDINGS_TABLE, hasFounding } from './founding.js';
export type { CatalogRead } from './journal/catalog.js';
export type { CommitAnswer, CommitHooks } from './journal/answers.js';
export { type CommitRequest, MAX_CHANGES, MAX_ENTRY_BYTES, payloadOf } from './journal/admission.js';
export type { Budgets } from './journal/clock.js';
export { crockford, newItemId, newRequestId, requestTime } from './journal/ids.js';
export { CATALOG_PREFIX, EPOCH_KEY, GENESIS_KEY, MAX_GENERATION, MAX_SEQ, entryKey } from './journal/keys.js';
export { voidCodeOf } from './journal/refusals.js';
export { CATALOG_KINDS, PICTURE_KIND, classOfKind, isPictureVersion, kindOfExt } from './rules/kinds.js';
export { isItemIdOf, isPath, timeOfRequestId } from './rules/values.js';
export type { RequestStatus, RootSummary } from './journal/status.js';
export type * from './journal/types.js';
export {
  type CatalogSite,
  type CatalogWriter,
  type SiteCatalog,
  openSiteCatalog,
  readCatalogWithin,
  unlessMoved,
} from './site-catalog.js';
export { type AssetBoundPage, mediaUpdatedPages } from './media-updated.js';
export { type AssetBinding, ASSET_USES_SCHEMA, type BoundAssetPage, assetBinding } from './asset-binding.js';
export { type AssetFacts, boundTo, factsOf, historyOf } from './asset-facts.js';
export {
  ASSET_OBJECTS,
  OriginalUnavailable,
  type ReadOriginal,
  objectKeyOf,
  readOriginal,
  requireOriginal,
  storedOriginals,
} from './asset-objects.js';
export { type ByteSpan, type Reading, heldByOriginal, openOriginal, storedPieces } from './original-stream.js';
export { badReference, unknownAsset } from './asset-problems.js';
export { type AssetAvailability, assetAvailability } from './asset-availability.js';
export { type ReviewedAssetsOptions, type ReviewedUses, readReviewedUses, reviewedAssets } from './reviewed-assets.js';
export {
  type AssetCatalog,
  type CheckedAssetsOptions,
  type FrozenNames,
  type NameMap,
  boundAssets,
  checkAgain,
  checkedAssets,
  type CheckedAssets,
  keptName,
} from './page-assets.js';
export { AssetIndex, type AssetName, nameOf } from './references.js';
export { usableAsset } from './usable.js';
export {
  type AssetReading,
  CatalogUnreadable,
  assetSyncOptions,
  imageLimitOf,
  siteAssetCatalog,
  siteAssets,
} from './site-assets.js';
export {
  type DraftUse,
  LocalAssets,
  type LocalFile,
  type LocalPicture,
  type LocalPictures,
  unaskedAssets,
} from './local/assets.js';
export { listDrafts, observeDrafts } from './local/draft-files.js';
export { type DraftsFolder, draftsFolderOf, formerDraftsOf } from './local/drafts-folder.js';
export { type DraftSource, localDrafts } from './local/drafts.js';
export {
  type AssetLink,
  type AssetServer,
  type AssetSource,
  type ItemVersionRef,
  type ItemsOf,
  type NamedItem,
  VersionsUnknown,
  ownAssets,
} from './local/server.js';
