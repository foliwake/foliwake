// A read-only check of a site's Cloudflare purge settings (admin "Check" on Delivery & cache).
//
// Two GET requests, never a purge: the token (`GET /user/tokens/verify`) and the zone it must purge
// (`GET /zones/{zone_id}`). Purge permission is reported only when Cloudflare lists it with the zone;
// an API token's permissions are otherwise not readable, and the only proof would be a purge.
//
// Messages are plain language and redacted: no token, no zone id, no provider response body (only
// Cloudflare's numeric error codes).
// https://developers.cloudflare.com/api/resources/user/subresources/tokens/methods/verify/
// https://developers.cloudflare.com/api/resources/zones/methods/get/
import type { CloudflarePlan, PublishConfig } from '../shared/config.js';

const API = 'https://api.cloudflare.com/client/v4';
const PLAN_ORDER: readonly CloudflarePlan[] = ['free', 'pro', 'business', 'enterprise'];
// The permission Cloudflare lists for a key that may purge the zone's cache.
const PURGE_PERMISSION = '#cache_purge:edit';
const DEFAULT_TIMEOUT_MS = 8000;

// Cloudflare error codes that mean "this token may not read the zone".
const NO_ZONE_PERMISSION_CODES = [9109, 10000];
// Cloudflare error codes that mean "no zone has this id".
const UNKNOWN_ZONE_CODES = [1001, 7003];

// The summary line of a report, by outcome.
const SUMMARY = {
  variableMissing:
    'Cloudflare was not contacted: a variable is missing. ' +
    'Publications keep their cache refresh pending until it is set.',
  unreachable: 'The check could not reach Cloudflare. Nothing was purged.',
  rateLimited: 'Cloudflare asked to slow down; the zone was not read. Nothing was purged.',
  zoneUnreadable: 'The zone could not be read. Nothing was purged.',
  problems: 'The read-only check found problems. Nothing was purged.',
};

export interface CloudflareCheckItem {
  name: string;
  ok: boolean;
  message: string;
}

export interface CloudflareCheckReport {
  ok: boolean;
  message: string;
  items: CloudflareCheckItem[];
  /** The zone's name as Cloudflare reports it (null when the zone was not read). */
  zoneName: string | null;
}

/** A site's Cloudflare purge settings, resolved from the configuration (values come from the environment). */
export interface CloudflareCheckSettings {
  zoneId: string | null;
  zoneIdEnv: string;
  token: string | null;
  tokenEnv: string;
  plan?: CloudflarePlan;
}

/**
 * The Cloudflare settings of a resolved site, alone or in `cache.providers`;
 * null when it purges no Cloudflare cache.
 */
export function cloudflareSettingsOf(cache: PublishConfig['cache']): CloudflareCheckSettings | null {
  if (cache.several) return cache.several.cloudflare;
  if (cache.provider !== 'cloudflare' || !cache.zoneIdEnv || !cache.tokenEnv) return null;
  return {
    zoneId: cache.zoneId ?? null,
    zoneIdEnv: cache.zoneIdEnv,
    token: cache.token,
    tokenEnv: cache.tokenEnv,
    ...(cache.plan ? { plan: cache.plan } : {}),
  };
}

interface ApiAnswer {
  status: number;
  success: boolean;
  codes: number[];
  result: Record<string, unknown> | null;
  retryAfterS: number | null;
}

/** Why a request got no HTTP answer, in one line without addresses or values. */
class NoAnswer extends Error {}

export interface CloudflareCheckOptions {
  fetch?: typeof fetch;
  /** Bound of each request. */
  timeoutMs?: number;
  /** Aborts both requests (the admin's check deadline). */
  signal?: AbortSignal;
}

type ApiBody = { success?: unknown; errors?: Array<{ code?: unknown }>; result?: unknown } | null;

/** Node's network error code (e.g. ECONNREFUSED), when the error carries a plain one. */
function networkCode(error: unknown): string | null {
  const code = (error as { cause?: { code?: unknown } }).cause?.code;
  return typeof code === 'string' && /^[A-Z_]+$/.test(code) ? code : null;
}

function noAnswerMessage(timedOut: boolean, timeoutMs: number, error: unknown): string {
  if (timedOut) return `Cloudflare did not answer within ${Math.round(timeoutMs / 1000)} s.`;
  const code = networkCode(error);
  const detail = code ? ` ${code}` : '';
  return `The Cloudflare API could not be reached from this server (network error${detail}).`;
}

/** The response's `result` when it is a plain object, else null. */
function objectResult(body: ApiBody): Record<string, unknown> | null {
  const result = body?.result;
  const isPlainObject = result !== null && typeof result === 'object' && !Array.isArray(result);
  return isPlainObject ? (result as Record<string, unknown>) : null;
}

function retryAfterSeconds(res: Response): number | null {
  const retryAfter = Number(res.headers.get('retry-after'));
  return Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null;
}

async function readAnswer(res: Response): Promise<ApiAnswer> {
  const body = (await res.json().catch(() => null)) as ApiBody;
  const codes = (body?.errors ?? []).map((e) => e.code).filter((c): c is number => typeof c === 'number');
  return {
    status: res.status,
    success: res.ok && body?.success === true,
    codes,
    result: objectResult(body),
    retryAfterS: retryAfterSeconds(res),
  };
}

async function get(url: string, token: string, options: CloudflareCheckOptions): Promise<ApiAnswer> {
  const { fetch: fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = options;
  const timeout = AbortSignal.timeout(timeoutMs);
  const init: RequestInit = {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  };
  let res: Response;
  try {
    res = await fetchImpl(url, init);
  } catch (error) {
    const timedOut = timeout.aborted || Boolean(signal?.aborted);
    throw new NoAnswer(noAnswerMessage(timedOut, timeoutMs, error));
  }
  return readAnswer(res);
}

/** The HTTP status and Cloudflare's error codes, for the end of a message. */
function codesOf(answer: ApiAnswer): string {
  const cloudflareCodes = answer.codes.length ? `, Cloudflare code ${answer.codes.join(', ')}` : '';
  return `HTTP ${answer.status}${cloudflareCodes}`;
}

function rateLimited(answer: ApiAnswer): string | null {
  if (answer.status !== 429) return null;
  const when = answer.retryAfterS ? `; try again in ${answer.retryAfterS} s` : '; try again in a minute';
  return `Cloudflare is limiting requests from this token${when}.`;
}

const hasAnyCode = (answer: ApiAnswer, codes: number[]): boolean => codes.some((c) => answer.codes.includes(c));

function tokenItem(answer: ApiAnswer, tokenEnv: string): CloudflareCheckItem {
  const fail = (message: string): CloudflareCheckItem => ({ name: 'Token', ok: false, message });
  const limited = rateLimited(answer);
  if (limited) return fail(limited);
  const status = answer.result?.status;
  if (answer.success && status === 'active') {
    return { name: 'Token', ok: true, message: `Cloudflare accepts the token in ${tokenEnv} (active).` };
  }
  if (answer.success) {
    const state = typeof status === 'string' ? status : 'not active';
    return fail(`The token in ${tokenEnv} is ${state}; create a new one in the Cloudflare dashboard.`);
  }
  return fail(
    `Cloudflare does not accept the token in ${tokenEnv}: it is invalid, revoked or mistyped (${codesOf(answer)}).`,
  );
}

/** The Token item when /user/tokens/verify refused the token but the zone accepted it. */
function accountTokenItem(tokenEnv: string): CloudflareCheckItem {
  const message =
    `Cloudflare accepts the token in ${tokenEnv} for this zone ` +
    '(it is not a user token, so /user/tokens/verify could not confirm it).';
  return { name: 'Token', ok: true, message };
}

function readableZoneItem(answer: ApiAnswer): CloudflareCheckItem {
  const name = typeof answer.result?.name === 'string' ? answer.result.name : 'unnamed';
  const status = typeof answer.result?.status === 'string' ? answer.result.status : 'unknown';
  const active = status === 'active';
  const note = active ? '' : ': it does not serve traffic yet';
  const message = `Zone "${name}" is reachable with this token (status ${status}${note}).`;
  return { name: 'Zone', ok: active, message };
}

/** Why Cloudflare refused to return the zone, as advice the owner can act on. */
function refusedZoneMessage(answer: ApiAnswer, settings: CloudflareCheckSettings): string {
  const codes = codesOf(answer);
  const noPermission = answer.status === 403 || hasAnyCode(answer, NO_ZONE_PERMISSION_CODES);
  const unknownZone = answer.status === 404 || answer.status === 400 || hasAnyCode(answer, UNKNOWN_ZONE_CODES);
  if (answer.status === 401) {
    return `Cloudflare refused the token in ${settings.tokenEnv} for this zone (${codes}).`;
  }
  if (noPermission) {
    return (
      `The token in ${settings.tokenEnv} has no permission to read this zone: ` +
      `give it Zone › Zone › Read and Zone › Cache Purge › Purge for it (${codes}).`
    );
  }
  if (unknownZone) {
    return (
      `Cloudflare has no zone with the id in ${settings.zoneIdEnv}: ` +
      `copy the Zone ID from the zone's Overview page (${codes}).`
    );
  }
  return `Cloudflare could not answer for this zone (${codes}); try again later.`;
}

function zoneItem(answer: ApiAnswer, settings: CloudflareCheckSettings): CloudflareCheckItem {
  const limited = rateLimited(answer);
  if (limited) return { name: 'Zone', ok: false, message: limited };
  if (answer.success) return readableZoneItem(answer);
  return { name: 'Zone', ok: false, message: refusedZoneMessage(answer, settings) };
}

function planItem(answer: ApiAnswer, configured: CloudflarePlan | undefined): CloudflareCheckItem | null {
  const plan = answer.result?.plan as { legacy_id?: unknown; name?: unknown } | undefined;
  const zonePlan = PLAN_ORDER.find((p) => p === plan?.legacy_id);
  if (!zonePlan) return null;
  const used = configured ?? 'free';
  const label = typeof plan?.name === 'string' ? plan.name : zonePlan;
  if (used === zonePlan) {
    return { name: 'Plan', ok: true, message: `${label}; purges are paced to its rate limit.` };
  }
  const configuredIsLower = PLAN_ORDER.indexOf(used) < PLAN_ORDER.indexOf(zonePlan);
  if (configuredIsLower) {
    const unset = configured ? '' : ' (no "plan" set)';
    const message =
      `The zone is on ${label}; purges are paced to the ${used} plan's lower limit${unset}. ` +
      `Set "plan": "${zonePlan}" to purge faster.`;
    return { name: 'Plan', ok: true, message };
  }
  const message =
    `The zone is on ${label}, but "plan" says ${used}: purges may exceed the zone's rate limit and be retried. ` +
    `Set "plan": "${zonePlan}".`;
  return { name: 'Plan', ok: false, message };
}

function permissionItem(answer: ApiAnswer): CloudflareCheckItem | null {
  const permissions = answer.result?.permissions;
  if (!Array.isArray(permissions) || permissions.length === 0) return null;
  if (permissions.includes(PURGE_PERMISSION)) {
    const message = 'Cloudflare lists cache purge among this key’s permissions for the zone.';
    return { name: 'Purge permission', ok: true, message };
  }
  const message =
    'Cloudflare does not list cache purge among this key’s permissions for the zone: ' +
    'publications could not refresh it.';
  return { name: 'Purge permission', ok: false, message };
}

function report(items: CloudflareCheckItem[], message: string, zoneName: string | null = null): CloudflareCheckReport {
  return { ok: items.every((i) => i.ok), message, items, zoneName };
}

/** The names of the variables that are not set on this server. */
function missingVariables(settings: CloudflareCheckSettings): string[] {
  const missing: string[] = [];
  if (!settings.zoneId) missing.push(settings.zoneIdEnv);
  if (!settings.token) missing.push(settings.tokenEnv);
  return missing;
}

function missingVariablesReport(missing: string[]): CloudflareCheckReport {
  const verb = missing.length > 1 ? 'are' : 'is';
  const message = `${missing.join(' and ')} ${verb} not set on this server (values are never shown).`;
  return report([{ name: 'Variables', ok: false, message }], SUMMARY.variableMissing);
}

/** GETs `url`; on no HTTP answer returns the one-line reason instead of throwing. */
async function tryGet(url: string, token: string, options: CloudflareCheckOptions): Promise<ApiAnswer | NoAnswer> {
  try {
    return await get(url, token, options);
  } catch (error) {
    if (error instanceof NoAnswer) return error;
    throw error;
  }
}

/** The items Cloudflare adds once the zone was read: its plan and the key's purge permission. */
function zoneDetailItems(zone: ApiAnswer, plan: CloudflarePlan | undefined): CloudflareCheckItem[] {
  if (!zone.success) return [];
  return [planItem(zone, plan), permissionItem(zone)].filter((i): i is CloudflareCheckItem => i !== null);
}

function successMessage(zoneName: string | null, permissionKnown: boolean): string {
  const unproven = permissionKnown
    ? ''
    : ' Cloudflare does not show whether the token may purge; only a publication proves it.';
  return `Token accepted and zone "${zoneName}" reachable.${unproven} Nothing was purged.`;
}

/** Checks the token and the zone with two GET requests. Never purges, never changes Cloudflare. */
export async function checkCloudflare(
  settings: CloudflareCheckSettings,
  options: CloudflareCheckOptions = {},
): Promise<CloudflareCheckReport> {
  const missing = missingVariables(settings);
  if (missing.length) return missingVariablesReport(missing);
  const { zoneId, token } = settings as CloudflareCheckSettings & { zoneId: string; token: string };
  const { tokenEnv, zoneIdEnv } = settings;
  const items: CloudflareCheckItem[] = [
    { name: 'Variables', ok: true, message: `${zoneIdEnv} and ${tokenEnv} are set (values are never shown).` },
  ];

  const verify = await tryGet(`${API}/user/tokens/verify`, token, options);
  if (verify instanceof NoAnswer) {
    items.push({ name: 'Token', ok: false, message: verify.message });
    return report(items, SUMMARY.unreachable);
  }
  if (verify.status === 429) {
    items.push(tokenItem(verify, tokenEnv));
    return report(items, SUMMARY.rateLimited);
  }

  const zone = await tryGet(`${API}/zones/${encodeURIComponent(zoneId)}`, token, options);
  if (zone instanceof NoAnswer) {
    items.push(tokenItem(verify, tokenEnv), { name: 'Zone', ok: false, message: zone.message });
    return report(items, SUMMARY.zoneUnreadable);
  }

  // An account-owned token is verified per account, so /user/tokens/verify may refuse a token the zone accepts.
  const acceptedByZoneOnly = !verify.success && zone.success;
  items.push(acceptedByZoneOnly ? accountTokenItem(tokenEnv) : tokenItem(verify, tokenEnv));
  items.push(zoneItem(zone, settings));
  const details = zoneDetailItems(zone, settings.plan);
  items.push(...details);

  const zoneName = zone.success && typeof zone.result?.name === 'string' ? zone.result.name : null;
  const permissionKnown = details.some((i) => i.name === 'Purge permission');
  const ok = items.every((i) => i.ok);
  return report(items, ok ? successMessage(zoneName, permissionKnown) : SUMMARY.problems, zoneName);
}
