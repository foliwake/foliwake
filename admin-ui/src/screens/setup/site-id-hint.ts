// The site-ID hint of the setup page: the one rule a typed ID breaks, from the rules the server serves
// (GET /api/site-id-rules). The server stays authoritative; these words only say which rule to fix first.
// Pure (no React): test/admin-ui/site-id-hint.test.js runs it in node.
import type { SiteIdRules } from '../../api/types';

const BRANCH_FIX = 'or turn branch previews off under Advanced';

/** The first character rule of these rules: created sites start with a letter, others with a letter or digit. */
function startRule(id: string, rules: SiteIdRules): string | null {
  if (rules.created) return /^[a-z]/.test(id) ? null : 'Start with a lowercase letter.';
  return /^[a-z0-9]/.test(id) ? null : 'Start with a lowercase letter or a digit.';
}

/** Single hyphens between letters or digits (created sites; generated branch preview addresses). */
function hyphenRule(id: string): string | null {
  if (id.includes('--')) return 'Use single hyphens only.';
  if (id.endsWith('-')) return 'End with a letter or a digit.';
  return null;
}

/** The rule of the server's own pattern that `id` breaks (null: it matches). */
function patternRule(id: string, rules: SiteIdRules): string | null {
  if (id.length > rules.maxLength) return `Use at most ${rules.maxLength} characters (now ${id.length}).`;
  if (/[^a-z0-9-]/.test(id)) return 'Use only lowercase letters a–z, digits 0–9 and hyphens.';
  const start = startRule(id, rules);
  if (start) return start;
  const hyphen = rules.created ? hyphenRule(id) : null;
  if (hyphen) return hyphen;
  return new RegExp(rules.pattern).test(id) ? null : (rules.summary ?? rules.rules.slice(0, 2).join(' '));
}

/** The branch-preview rule of generated addresses (null: the ID fits, or there is none). */
function branchRule(id: string, rules: SiteIdRules): string | null {
  const max = rules.managedMaxLength;
  if (max === undefined) return null;
  if (id.length > max) return `Use at most ${max} characters to keep branch preview addresses, ${BRANCH_FIX}.`;
  const hyphen = hyphenRule(id);
  if (hyphen) return `${hyphen.slice(0, -1)} to keep branch preview addresses, ${BRANCH_FIX}.`;
  const pattern = rules.managedPattern;
  return pattern && !new RegExp(pattern).test(id) ? `This ID has no branch preview addresses; ${BRANCH_FIX}.` : null;
}

/** Client hint from the SERVED rules: the one rule to fix, or undefined when the ID fits them. */
export function idHint(
  id: string,
  rules: SiteIdRules | null,
  managed: boolean,
  branchOff: boolean,
): string | undefined {
  if (!rules) return undefined;
  if (!id) return 'Enter a site ID.';
  const broken = patternRule(id, rules) ?? (managed && !branchOff ? branchRule(id, rules) : null);
  return broken ?? undefined;
}

/** The rules in one line under the field. */
export function idRulesLine(rules: SiteIdRules): string {
  return rules.summary ?? rules.rules.slice(0, 2).join(' ');
}
