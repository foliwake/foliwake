// What a connection check found, in the owner's words: the outcome, its headline and the "To fix" text by
// step and code. Core sends fixed texts per step, the provider's HTTP status and a known S3 error code,
// never the provider's own words; the fixes for a kind of storage live here. No React, so a test reads it.
import type {
  CheckStorageTargetResult,
  KeyField,
  ProbeStep,
  ProbeStepId,
  StorageKind,
} from '../../../api/storage-types';

export type CheckOutcome =
  'pass' | 'missing' | 'permission' | 'bad-key' | 'not-empty' | 'used' | 'foreign' | 'space' | 'failed';

/** A refusal of the check itself (core's error code and message), shown instead of a step list. */
export interface CheckRefusal {
  code: string;
  message: string;
}

/** The step's name in a list and in a headline. */
export const STEP_NAME: Record<ProbeStepId, string> = {
  env: 'Key variables',
  reach: 'Reach the bucket',
  list: 'List the bucket',
  empty: 'The bucket is empty',
  write: 'Write a test file',
  read: 'Read it back',
  conditional: 'Safe writes',
  delete: 'Delete the test file',
  space: 'Free space',
};

const DENIED_CODES = new Set(['AccessDenied', 'AllAccessDisabled', 'UnauthorizedAccess', 'AccountProblem']);
const BAD_KEY_CODES = new Set(['InvalidAccessKeyId', 'SignatureDoesNotMatch', 'InvalidToken', 'ExpiredToken']);

/** The first step that failed; undefined when none did. */
export function failedStep(result: CheckStorageTargetResult): ProbeStep | undefined {
  return result.steps.find((step) => step.ok === false);
}

function providerOutcome(step: ProbeStep): CheckOutcome | null {
  const code = step.provider?.code ?? null;
  if (code !== null && BAD_KEY_CODES.has(code)) return 'bad-key';
  if (code !== null && DENIED_CODES.has(code)) return 'permission';
  if (step.provider?.status === 403) return 'permission';
  return null;
}

/** What the check found, as one outcome. */
export function checkOutcome(result: CheckStorageTargetResult): CheckOutcome {
  if (result.ok) return 'pass';
  const step = failedStep(result);
  if (!step) return 'failed';
  if (step.id === 'env' && step.variable) return 'missing';
  if (step.code === 'STORAGE_TARGET_FOREIGN') return 'foreign';
  if (step.code === 'STORAGE_TARGET_NOT_EMPTY') return 'not-empty';
  if (step.code === 'STORAGE_TARGET_USED') return 'used';
  if (step.code === 'STORAGE_TARGET_NO_SPACE') return 'space';
  return providerOutcome(step) ?? 'failed';
}

const CANNOT: Partial<Record<ProbeStepId, string>> = {
  reach: 'The key was refused at the bucket',
  list: 'The key can’t list the bucket',
  write: 'The key can’t write files',
  read: 'The key can’t read files',
  conditional: 'The key can’t make safe writes',
  delete: 'The key can’t delete files',
};

/** The headline of a check that did not pass (the missing variable is named by the caller). */
export function failedHeadline(outcome: CheckOutcome, step: ProbeStep | undefined): string {
  if (outcome === 'bad-key') return 'The key was not accepted';
  if (outcome === 'permission') return (step && CANNOT[step.id]) ?? 'The key was refused';
  if (outcome === 'not-empty') return 'The bucket already holds files';
  if (outcome === 'used') return 'The bucket was used before and cannot be used again';
  if (outcome === 'foreign') return 'The bucket holds another Foliwake site';
  if (outcome === 'space') return 'Not enough free disk space';
  return step ? `The check stopped at “${STEP_NAME[step.id]}”` : 'The check did not pass';
}

const PERMISSION_FIX: Record<Exclude<StorageKind, 'local'>, (bucket: string) => string> = {
  r2: (bucket) => `In Cloudflare, give this API token Object Read & Write on ${bucket}, then check again.`,
  s3: (bucket) =>
    `In AWS, allow this key s3:ListBucket, s3:GetObject, s3:PutObject and s3:DeleteObject on ${bucket}, ` +
    'then check again.',
  other: (bucket) =>
    `At your provider, let this key list, read, write and delete files in ${bucket}, then check again.`,
};

interface FixContext {
  kind: StorageKind;
  bucket: string;
  keyIdEnv: string;
  secretEnv: string;
}

/** The "To fix" text of an outcome; null when the step's own message says it all. */
export function fixText(outcome: CheckOutcome, step: ProbeStep | undefined, context: FixContext): string | null {
  const bucket = context.bucket || 'the bucket';
  if (outcome === 'missing') {
    const where = 'the .env file next to docker-compose.yml';
    return `Add it to the server’s environment (${where}), restart Foliwake, then check again.`;
  }
  if (outcome === 'permission' && context.kind !== 'local') {
    const why = step?.id === 'delete' ? ' Foliwake needs delete to clean up after a cancelled move and to reset.' : '';
    return PERMISSION_FIX[context.kind](bucket) + why;
  }
  if (outcome === 'bad-key') {
    return (
      `The values of ${context.keyIdEnv} and ${context.secretEnv} on the server were refused. Put a valid key ` +
      'for this account in them, restart Foliwake, then check again.'
    );
  }
  if (outcome === 'not-empty')
    return `Choose an empty bucket. Foliwake never mixes a site into a bucket that holds files.`;
  if (outcome === 'foreign') return 'Choose another bucket: every site needs its own.';
  if (outcome === 'space') return 'Free up space on the server’s disk, or choose a bucket instead.';
  return null;
}

/** The variable named in a missing-variable outcome, and the field to mark. */
export function missingVariable(
  result: CheckStorageTargetResult,
  names: Record<KeyField, string>,
): { field: KeyField; name: string } | null {
  const step = failedStep(result);
  if (!step || step.id !== 'env' || !step.variable) return null;
  return { field: step.variable, name: names[step.variable] };
}

/** One step's status word, for screen readers and the list. */
export function stepWord(step: ProbeStep): 'Passed' | 'Failed' | 'Not tried' {
  if (step.ok === true) return 'Passed';
  if (step.ok === false) return 'Failed';
  return 'Not tried';
}

/** "R2 answered 403 AccessDenied." — what the provider said, status and code only. */
export function providerLine(step: ProbeStep, kind: StorageKind): string | null {
  if (!step.provider) return null;
  const who = kind === 'r2' ? 'R2' : kind === 's3' ? 'AWS' : 'The storage';
  const code = step.provider.code ? ` ${step.provider.code}` : '';
  return `${who} answered ${step.provider.status}${code}.`;
}

const REFUSAL_HEAD: Record<string, string> = {
  STORAGE_TARGET_SAME: 'This is the storage the site uses now',
  STORAGE_TARGET_IN_USE: 'Another site of this server uses this bucket',
  STORAGE_TARGET_INVALID: 'Some fields are not right',
  STORAGE_LOCAL_UNAVAILABLE: 'This server has no storage on its own disk for sites',
};

/** The headline of a refused check. */
export function refusalHeadline(refusal: CheckRefusal): string {
  return REFUSAL_HEAD[refusal.code] ?? 'The check could not run';
}
