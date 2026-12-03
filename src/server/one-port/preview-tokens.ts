// Each site's own preview token without a stored secret per site: a site whose `previewTokenEnv` is
// `<SITE>__PREVIEW_TOKEN` (its own credential namespace, src/core/sites/tenant-rules.ts) and that the
// environment leaves unset gets HMAC(FOLIWAKE_PREVIEW_SECRET, site, name). Tokens of two sites never
// match, so a credential added for one site cannot open another. A value set in the environment wins
// (an operator who hands a token to scripts sets it explicitly). Other names are left alone.
import { createHmac } from 'node:crypto';

import { MIN_PREVIEW_TOKEN_LENGTH } from '@foliwake/origin/server';

import { credentialPrefixOf } from '../../core/sites/tenant-rules.js';
import type { ProjectConfig } from '../../sites/config.js';

export const PREVIEW_SECRET_ENV = 'FOLIWAKE_PREVIEW_SECRET';

/** The name a site's derived token lives under, or null when its id has no credential namespace. */
export function previewTokenEnvOf(siteId: string): string | null {
  const prefix = credentialPrefixOf(siteId);
  return prefix ? `${prefix}PREVIEW_TOKEN` : null;
}

export function derivedPreviewToken(secret: string, siteId: string): string {
  return createHmac('sha256', secret).update(`foliwake-preview-token\0${siteId}`).digest('base64url');
}

/**
 * The preview token a site's preview listener accepts in this process: the value of its `previewTokenEnv`,
 * or the derived one when the name is the site's own and the environment leaves it unset (as above).
 * Null when it has none.
 */
export function previewTokenOf(
  site: { id: string; previewTokenEnv: string | null },
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const name = site.previewTokenEnv;
  if (!name) return null;
  const set = env[name];
  if (set) return set;
  const secret = env[PREVIEW_SECRET_ENV];
  return secret && name === previewTokenEnvOf(site.id) ? derivedPreviewToken(secret, site.id) : null;
}

/** Puts the derived token of every site that needs one into `env`; true when it set any (load the configuration again). */
export function supplyPreviewTokens(project: ProjectConfig, env: NodeJS.ProcessEnv = process.env): boolean {
  const secret = env[PREVIEW_SECRET_ENV];
  if (!secret) return false;
  let supplied = false;
  for (const site of project.sites.values()) {
    const name = site.previewTokenEnv;
    if (!name || name !== previewTokenEnvOf(site.id) || env[name] !== undefined) continue;
    env[name] = derivedPreviewToken(secret, site.id);
    supplied = true;
  }
  return supplied;
}

/**
 * Refuses a preview token set by hand that is shorter than the network bind policy asks for: the preview
 * listener of `foliwake server` is reachable from the network, and a short token can be guessed.
 * Derived tokens are always long enough. The message names the variable, never its value.
 */
export function assertStrongPreviewTokens(project: Pick<ProjectConfig, 'sites'>): void {
  for (const site of project.sites.values()) {
    if (site.previewToken === null || site.previewToken.length >= MIN_PREVIEW_TOKEN_LENGTH) continue;
    throw new Error(
      `Site ${site.id}: the preview token in ${site.previewTokenEnv} must have at least ${MIN_PREVIEW_TOKEN_LENGTH} ` +
        `characters. Set a longer one, or unset it to use the token derived from ${PREVIEW_SECRET_ENV}.`,
    );
  }
}
