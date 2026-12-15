// Format 1 of the committed eligibility index.
// Pure functions: build, merge, parse, look up, pack. No store access; nothing in the engine calls this yet.
export * from './format.js';
export { ELIGIBILITY_KEY, eligibilityKey } from './keys.js';
export {
  buildEligibilityIndex,
  eligibilityWarnings,
  layoutBits,
  type EligibilityAdditions,
  type EligibilityBuild,
  type EligibilityDiagnostic,
  type EligibilitySetsInput,
} from './build.js';
export { mergeEligibilityIndex, type EligibilityMerge } from './merge.js';
export {
  parseRoot,
  parseShard,
  parseEligibilityField,
  type Parsed,
  type ParseFailureCode,
  type RootContext,
  type ShardContext,
} from './parse.js';
export { shardPlace, lookupMember, sortedHas, type ShardPlace, type LookupOutcome } from './lookup.js';
export * from './packed.js';
export { holdShard, heldLookup, heldByteLength, type HeldShard, type HeldLookup } from './held.js';
