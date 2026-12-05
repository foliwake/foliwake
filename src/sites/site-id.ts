// The site-ID rules as data (admin setup, `GET /api/site-id-rules`). The
// patterns are the loader's own (src/sites/config.ts SITE_ID, the branch-host
// rule of src/branches/names.ts); nothing here is a second definition. The
// dashboard uses them for help text and inline hints only: the server stays
// authoritative (validation, collisions, managed host limits).
import { DNS_LABEL_MAX, SITE_BRANCH_HOST_SITE_MAX, SITE_BRANCH_SITE_PATTERN } from '@foliwake/release-formats/branches';
import { CREATED_SITE_ID } from '../core/sites/create-schema.js';
import type { AddressDefaults } from './addresses.js';
import { SITE_ID } from './config.js';

export interface SiteIdRules {
  /** Source of the loader's SITE_ID pattern (every site ID must match it). */
  pattern: string;
  minLength: number;
  maxLength: number;
  /**
   * Present when the installation has generated addresses: a site that keeps
   * the generated branch preview hosts needs an ID of at most this length
   * matching `managedPattern` (or branch hosts turned off for that site).
   */
  managedMaxLength?: number;
  managedPattern?: string;
  /** True on a server that creates its sites (`provisioning`): the stricter rule of `sites.create`. */
  created?: true;
  /** The rules of a valid ID in one line, for the hint under the field. */
  summary: string;
  /** The same rules as plain sentences, for help text. */
  rules: string[];
}

const CREATED_SUMMARY =
  'Up to 12 characters: lowercase letters, digits and single hyphens; starts with a letter, ends with a letter or digit.';
const SITE_SUMMARY = '1 to 40 characters: lowercase letters, digits and hyphens; starts with a letter or digit.';
const MANAGED_SUMMARY =
  'Up to 12 characters, single hyphens and none at either end keep branch preview addresses; up to 40 without them.';

/** The rules of a site created by this server (`sites.create`, src/core/sites/create-schema.ts). */
function createdSiteIdRules(): SiteIdRules {
  const rules = [
    '1 to 12 characters: lowercase letters a–z, digits 0–9 and single hyphens.',
    'Starts with a letter and ends with a letter or a digit.',
    'Unique on this server: the server rejects an ID that another site already uses.',
    'Fixed once the site is created: it names the site’s storage binding and state.',
  ];
  return { pattern: CREATED_SITE_ID.source, minLength: 1, maxLength: 12, created: true, summary: CREATED_SUMMARY, rules };
}

/**
 * The rules for a new site of an installation with these address defaults (null: every site sets its own
 * addresses). `creates`: the server creates its sites (`provisioning`), so the rule of `sites.create` applies.
 */
export function siteIdRules(defaults: Pick<AddressDefaults, 'previewDomain' | 'historyDomain'> | null, creates = false): SiteIdRules {
  if (creates) return createdSiteIdRules();
  const rules = [
    '1 to 40 characters: lowercase letters a–z, digits 0–9 and hyphens.',
    'Starts with a lowercase letter or a digit.',
    'Unique in this configuration: the server rejects an ID that another site already uses.',
    'Fixed once the site is created: it names the site’s storage binding and state.',
  ];
  const out: SiteIdRules = { pattern: SITE_ID.source, minLength: 1, maxLength: 40, summary: SITE_SUMMARY, rules };
  if (defaults) {
    out.managedMaxLength = SITE_BRANCH_HOST_SITE_MAX;
    out.managedPattern = SITE_BRANCH_SITE_PATTERN.source;
    out.summary = `${SITE_SUMMARY} ${MANAGED_SUMMARY}`;
    rules.push(
      `Generated branch preview addresses (<branch>--<site ID>.${defaults.previewDomain}) need an ID of at most ${SITE_BRANCH_HOST_SITE_MAX} characters, single hyphens only and no hyphen at the start or end (one DNS label is at most ${DNS_LABEL_MAX} characters). A longer ID needs branch previews turned off for the site.`,
    );
    if (defaults.historyDomain) rules.push('Website history addresses use the same short form; a site whose ID does not fit has no history addresses.');
  }
  return out;
}
