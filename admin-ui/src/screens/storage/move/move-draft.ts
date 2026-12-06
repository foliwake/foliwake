// Step 1 of "Move storage…", Where to: the place picked and its fields, as the owner types them, and the
// target input of `sites.checkStorageTarget` made from them. Key fields hold variable NAMES; a key value
// never passes through the page. The format rules mirror core's input schema, so a typo is shown at once.
import type { StorageKind, StorageTarget } from '../../../api/storage-types';

export interface MoveDraft {
  kind: StorageKind | null;
  accountId: string;
  bucket: string;
  region: string;
  endpoint: string;
  keyIdEnv: string;
  secretEnv: string;
}

export type DraftField = Exclude<keyof MoveDraft, 'kind'>;

export const EMPTY_DRAFT: MoveDraft = {
  kind: null,
  accountId: '',
  bucket: '',
  region: '',
  endpoint: '',
  keyIdEnv: '',
  secretEnv: '',
};

/** The fields each kind asks for, in the order they are shown. */
export const FIELDS_OF: Record<StorageKind, readonly DraftField[]> = {
  local: [],
  r2: ['accountId', 'bucket', 'keyIdEnv', 'secretEnv'],
  s3: ['region', 'bucket', 'keyIdEnv', 'secretEnv'],
  other: ['endpoint', 'region', 'bucket', 'keyIdEnv', 'secretEnv'],
};

const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;

const RULES: Record<DraftField, { test: (value: string) => boolean; message: string }> = {
  accountId: { test: (v) => /^[0-9a-f]{32}$/.test(v), message: 'An account ID is 32 letters a–f and digits.' },
  bucket: {
    test: (v) => /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(v),
    message: '3 to 63 lowercase letters, digits, dots and hyphens.',
  },
  region: { test: (v) => /^[a-z0-9-]{1,32}$/.test(v), message: 'A region such as eu-west-1: lowercase, no spaces.' },
  endpoint: { test: isWebAddress, message: 'An address that starts with https:// (or http://).' },
  keyIdEnv: { test: (v) => ENV_NAME.test(v), message: 'A variable name: capital letters, digits and _.' },
  secretEnv: { test: (v) => ENV_NAME.test(v), message: 'A variable name: capital letters, digits and _.' },
};

function isWebAddress(value: string): boolean {
  if (value.length > 300) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/** The field values as they are sent: trimmed. */
function clean(draft: MoveDraft): MoveDraft {
  const trimmed = Object.entries(draft).map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value]);
  return Object.fromEntries(trimmed) as MoveDraft;
}

/** What is wrong with the fields of the picked kind, by field; empty when the check may run. */
export function draftProblems(draft: MoveDraft): Partial<Record<DraftField, string>> {
  if (!draft.kind) return {};
  const values = clean(draft);
  const problems: Partial<Record<DraftField, string>> = {};
  for (const field of FIELDS_OF[draft.kind]) {
    const value = values[field];
    if (value === '') problems[field] = 'Fill this in.';
    else if (!RULES[field].test(value)) problems[field] = RULES[field].message;
  }
  return problems;
}

/** The target input of the check; null while nothing is picked. */
export function targetOf(draft: MoveDraft): StorageTarget | null {
  const d = clean(draft);
  const keys = { bucket: d.bucket, keyIdEnv: d.keyIdEnv, secretEnv: d.secretEnv };
  switch (d.kind) {
    case null:
      return null;
    case 'local':
      return { kind: 'local' };
    case 'r2':
      return { kind: 'r2', accountId: d.accountId, ...keys };
    case 's3':
      return { kind: 's3', region: d.region, ...keys };
    case 'other':
      return { kind: 'other', endpoint: d.endpoint, region: d.region, ...keys };
  }
}

/** The same target, as one string: a check passed for another draft does not count. */
export function draftKey(draft: MoveDraft): string {
  return JSON.stringify(targetOf(draft));
}

/** The endpoint the fields lead to, before the check resolves it; null until there is enough. */
export function endpointPreview(draft: MoveDraft): string | null {
  const d = clean(draft);
  if (d.kind === 'r2')
    return RULES.accountId.test(d.accountId) ? `https://${d.accountId}.r2.cloudflarestorage.com` : null;
  if (d.kind === 's3') return RULES.region.test(d.region) ? `https://s3.${d.region}.amazonaws.com` : null;
  if (d.kind === 'other') return d.endpoint === '' ? null : d.endpoint;
  return null;
}

/** Core's short field message as a sentence of its own. */
function fieldMessage(message: string): string {
  if (message === 'cannot name this variable')
    return 'Foliwake cannot use this variable: it is one of its own or the system’s.';
  const sentence = message.charAt(0).toUpperCase() + message.slice(1);
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

/** Core's field paths (`target.bucket`) as the draft's fields. */
export function fieldsFromCore(fields: Record<string, string>): Partial<Record<DraftField, string>> {
  const known = Object.keys(RULES) as DraftField[];
  const mapped = Object.entries(fields)
    .map(([path, message]) => [path.replace(/^target\./, ''), fieldMessage(message)] as const)
    .filter(([field]) => known.includes(field as DraftField));
  return Object.fromEntries(mapped);
}
