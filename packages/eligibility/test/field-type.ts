// Type-level tests of the eligibility field (no runtime). Checked by `tsc -p packages/eligibility/test`, which
// `pnpm typecheck` and test/eligibility-index/field-type.test.js run.
//
// The record type declares the field by shape (it cannot import this package), so the two declarations are
// held together here: they must be exactly equal, in both directions, and both must refuse a value with both
// members, with neither, or with another member.
import type { EligibilityField } from '@foliwake/eligibility';
import type { SiteReleaseRecord } from '@foliwake/versioned-repository/foliwake-records';

type RecordField = NonNullable<SiteReleaseRecord['eligibility']>;

/** True only when A and B are the same type: mutual assignability is not enough for optional `never` members. */
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

const isExpected = <T extends true>(value: T) => value;

isExpected<Equal<RecordField, EligibilityField>>(true);
isExpected<Equal<EligibilityField, RecordField>>(true);

const DIGEST = 'sha256:0000000000000000000000000000000000000000000000000000000000000000';

export const withRoot: EligibilityField = { epoch: 1, root: DIGEST };
export const rootless: EligibilityField = { epoch: 1, unindexed: 'overflow' };
export const recordWithRoot: RecordField = { epoch: 1, root: DIGEST };
export const recordRootless: RecordField = { epoch: 2, unindexed: 'damaged_base' };

// @ts-expect-error both members
export const both: EligibilityField = { epoch: 1, root: DIGEST, unindexed: 'overflow' };
// @ts-expect-error neither member
export const neither: EligibilityField = { epoch: 1 };
// @ts-expect-error another member
export const other: EligibilityField = { epoch: 1, root: DIGEST, other: true };
// @ts-expect-error an unknown reason
export const unknownReason: EligibilityField = { epoch: 1, unindexed: 'missing' };

// @ts-expect-error both members
export const recordBoth: RecordField = { epoch: 1, root: DIGEST, unindexed: 'overflow' };
// @ts-expect-error neither member
export const recordNeither: RecordField = { epoch: 1 };
// @ts-expect-error another member
export const recordOther: RecordField = { epoch: 1, unindexed: 'overflow', other: true };
