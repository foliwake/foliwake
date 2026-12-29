// Whether the bucket says that its objects are locked against deletion. Services tell it in S3's way or not at all, and
// often not to a key with few rights: then only the provider's own page knows, which is said.
import { bucketClient } from '../../../store/bucket-admin.js';
import type { S3StoreOptions } from '../../../store/s3.js';
import { refusalOf } from './bucket-failure.js';

export type LockRules =
  /** `rule`: what holds for every new object, such as `COMPLIANCE, 30 days`; null: locks are possible, none is set. */
  { seen: 'on'; rule: string | null } | { seen: 'off' } | { seen: 'unknown'; why: string };

const TIMEOUT_MS = 20_000;
const MAX_ANSWER = 64 * 1024;

const textOf = (xml: string, tag: string): string | null =>
  new RegExp(`<${tag}>([A-Za-z0-9]{1,20})</${tag}>`).exec(xml)?.[1] ?? null;

function ruleIn(xml: string): string | null {
  const [mode, days, years] = ['Mode', 'Days', 'Years'].map((tag) => textOf(xml, tag));
  if (!mode || !(days ?? years)) return null;
  return `${mode}, ${days ? `${days} days` : `${years} years`}`;
}

export function lockRulesOf(status: number, xml: string): LockRules {
  if (status === 200 && textOf(xml, 'ObjectLockEnabled') === 'Enabled') return { seen: 'on', rule: ruleIn(xml) };
  const { code } = refusalOf(new Error(`HTTP ${status} ${textOf(xml, 'Code') ?? ''}`));
  if (/ObjectLockConfigurationNotFoundError/.test(xml)) return { seen: 'off' };
  return { seen: 'unknown', why: `HTTP ${status}${code ? ` ${code}` : ''}` };
}

export async function readLockRules(config: S3StoreOptions): Promise<LockRules> {
  const { client, base } = bucketClient(config);
  try {
    const request = await client.sign(`${base}?object-lock`, { method: 'GET' });
    const answer = await fetch(request, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    return lockRulesOf(answer.status, (await answer.text()).slice(0, MAX_ANSWER));
  } catch {
    return { seen: 'unknown', why: 'no answer' };
  }
}
