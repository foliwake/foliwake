// Credential names a plugin is never given: the engine's own secrets and settings.
// A source's credential field names a variable; the engine resolves it and hands the value to plugin
// code, which may send it anywhere. A configuration must not be able to route the server's own
// secrets that way (`"password": "FOLIWAKE_AUTH_SECRET"`). Reserved, by rule rather than by list,
// so a setting added later is covered without anyone remembering to add it:
//   - every name with Foliwake's prefix, `FOLIWAKE_…`: settings, the sign-in and session secrets,
//     the preview secret, the default store keys, mail and integration tokens;
//   - a site's preview token, `<SITE>__PREVIEW_TOKEN` (derived from the preview secret);
//   - the trace exporter's settings, `OTEL_…` (its headers may carry a collector token).
// A site's own credentials use its namespace (`<SITE>__…`, src/core/sites/tenant-rules.ts) or any other
// name. Names are compared in upper case: some platforms look variables up case-insensitively.
// Checked when a source configuration loads (src/sources/config.ts) and again when values are resolved
// for a plugin (src/sources/source-credentials.ts), so a check that was bypassed still fails closed.
import { BRAND } from '@foliwake/release-formats/brand';

const NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const PREVIEW_TOKEN_SUFFIX = '__PREVIEW_TOKEN';
const TRACE_EXPORTER_PREFIX = 'OTEL_';

/** Why the engine keeps this name to itself, or null when a plugin may be given it. */
function reservedBecause(name: string): string | null {
  const upper = name.toUpperCase();
  if (upper.startsWith(BRAND.envPrefix)) return `names starting with ${BRAND.envPrefix} are ${BRAND.displayName}'s own`;
  if (upper.endsWith(PREVIEW_TOKEN_SUFFIX)) return "it is a site's preview token";
  if (upper.startsWith(TRACE_EXPORTER_PREFIX)) return 'it configures the trace exporter';
  return null;
}

/** Whether a plugin may never be given this name's value. */
export function isReservedCredentialName(name: string): boolean {
  return reservedBecause(name) !== null;
}

/** Why `name` cannot be a plugin credential, with the fix, or null. `what` names the field in the message. */
export function reservedCredentialProblem(name: string, what: string): string | null {
  const reason = reservedBecause(name);
  if (reason === null) return null;
  return (
    `${what}: ${name} is reserved for ${BRAND.displayName} itself (${reason}) and is never given to a plugin; ` +
    `store the value under a name of its own (\`${BRAND.command} credential set MYSITE__GOOGLE_SA_KEY …\`) ` +
    'and name that here'
  );
}

/** The resolution-time check: a malformed or reserved name is refused before any backend is asked. */
export function pluginCredentialProblem(name: string, what: string): string | null {
  // Never quoted: a malformed name may be the secret itself, pasted into the wrong field.
  if (!NAME.test(name)) return `${what} is not a credential name (upper case, digits, underscore)`;
  return reservedCredentialProblem(name, what);
}
