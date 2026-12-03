// The site-ID rules as data (admin setup, `GET /api/site-id-rules`). The
// patterns are the loader's own (src/sites/config.ts SITE_ID, the branch-host
// rule of src/branches/names.ts); nothing here is a second definition. The
// dashboard uses them for help text and inline hints only: the server stays
// authoritative (validation, collisions, managed host limits).
import { DNS_LABEL_MAX, SITE_BRANCH_HOST_SITE_MAX, SITE_BRANCH_SITE_PATTERN } from '@foliwake/release-formats/branches';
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
  /** The same rules as plain sentences, for help text. */
  rules: string[];
}

/** The rules for a new site of an installation with these address defaults (null: every site sets its own addresses). */
export function siteIdRules(defaults: Pick<AddressDefaults, 'previewDomain' | 'historyDomain'> | null): SiteIdRules {
  const rules = [
    '1 to 40 characters: lowercase letters a–z, digits 0–9 and hyphens.',
    'Starts with a lowercase letter or a digit.',
    'Unique in this configuration: the server rejects an ID that another site already uses.',
    'Fixed once the site is created: it names the site’s storage binding and state.',
  ];
  const out: SiteIdRules = { pattern: SITE_ID.source, minLength: 1, maxLength: 40, rules };
  if (defaults) {
    out.managedMaxLength = SITE_BRANCH_HOST_SITE_MAX;
    out.managedPattern = SITE_BRANCH_SITE_PATTERN.source;
    rules.push(
      `Generated branch preview addresses (<branch>--<site ID>.${defaults.previewDomain}) need an ID of at most ${SITE_BRANCH_HOST_SITE_MAX} characters, single hyphens only and no hyphen at the start or end (one DNS label is at most ${DNS_LABEL_MAX} characters). A longer ID needs branch previews turned off for the site.`,
    );
    if (defaults.historyDomain) rules.push('Website history addresses use the same short form; a site whose ID does not fit has no history addresses.');
  }
  return out;
}
