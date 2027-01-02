// Which environment variables a configuration may name as credentials (storage
// keys, preview and purge tokens, source credentials, remote passwords).
// The engine sends such a value to an address the same file names, so a file
// must not be able to name an unrelated secret: a review showed
// `accessKeyEnv: "FOLIWAKE_TOKEN"` turning the server sign-in token into an S3
// access key in a request to the file's endpoint. Applies to every
// configuration, named or found; a discovered one must also be trusted
// (src/shared/config-trust.ts), which covers secrets this rule cannot know about.
//
// A credential name:
//  - is an upper-case variable name;
//  - is not one of Foliwake's own variables, except the defaults that are
//    site credentials by design (SITE_CREDENTIAL_DEFAULTS);
//  - is not a system variable (PATH, HOME, USER, SHELL, BASH_ENV, …) or one with a
//    prefix of a system, Git or language runtime (SSH_, GIT_, NODE_, NPM_CONFIG_,
//    PYTHON, RUBY, PERL5, JAVA_, …), which configure programs rather than hold
//    this site's credentials.
// A denylist, not a "looks like a credential" allowlist: other services'
// secrets (GITHUB_TOKEN, AWS_SECRET_ACCESS_KEY) look like credentials and
// would pass any such pattern, while existing configurations use names such
// as SITE_PURGE or DEMO_PW. Unrelated secrets are kept out by trust instead:
// a found file is used only after a person read it (`foliwake config trust`
// lists every variable it names) or named it.
// A source credential is handed to plugin code, so it is checked against the stricter reserved
// names too (sourceCredentialProblem; src/credentials/reserved.ts: FOLIWAKE_, preview tokens, OTEL_).
import { reservedCredentialProblem } from '../credentials/reserved.js';

const NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const SYSTEM_NAMES = new Set([
  'PATH',
  'HOME',
  'USER',
  'USERNAME',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TERM',
  'TERM_PROGRAM',
  'LANG',
  'LANGUAGE',
  'TZ',
  'EDITOR',
  'VISUAL',
  'PAGER',
  'HOSTNAME',
  'HOST',
  'MAIL',
  'DISPLAY',
  'COLUMNS',
  'LINES',
  'SHLVL',
  'CI',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_ENV',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'ENV',
  'PROMPT_COMMAND',
  'IFS',
  'CDPATH',
  'MANPATH',
  'INFOPATH',
  'CLASSPATH',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CURL_CA_BUNDLE',
]);
const SYSTEM_PREFIXES = [
  'SSH_',
  'LC_',
  'XDG_',
  'DYLD_',
  'LD_',
  'GIT_',
  'NODE_',
  'NPM_CONFIG_',
  'YARN_',
  'PNPM_',
  'PYTHON',
  'PIP_',
  'RUBY',
  'GEM_',
  'BUNDLE_',
  'PERL5',
  'PERL_',
  'JAVA_',
  '_JAVA_',
  'JDK_',
  'BASH_',
  'ZSH',
  'DOCKER_',
  'KUBE',
  'SUDO_',
  'GPG_',
  'GNUPG',
];
const OWN_PREFIXES = ['FOLIWAKE_'];

/** Foliwake's own variables that a site may name for the same purpose (setup and docs use them). */
export const SITE_CREDENTIAL_DEFAULTS: ReadonlySet<string> = new Set([
  'S3_ACCESS_KEY',
  'S3_SECRET_KEY',
  'STORAGE_ACCESS_KEY_ID',
  'STORAGE_SECRET_ACCESS_KEY',
  'PREVIEW_TOKEN',
]);

/**
 * Every variable the engine reads for itself (without its prefix). Never a site
 * credential: test/sites/credential-env.test.js fails when the engine reads a
 * variable that is in neither this list nor SITE_CREDENTIAL_DEFAULTS.
 */
export const ENGINE_VARIABLES: ReadonlySet<string> = new Set([
  'CREDENTIALS_DIR', // the folder of stored credentials (src/credentials/file-backend.ts)
  'CACHE_DIR', // the user's cache folder of the CLI's file commands (src/files/local/cache-dir.ts)
  'DEFAULT_CONFIG', // the configuration an installation offers when nobody names one (src/cli/default-config.ts)
  'HASH_CACHE', // on/off for the CLI's hash cache (src/files/local/hash-cache.ts)
  'REDIRECT_ORIGINS',
  'PUBLIC_SITE_PORT', // the one public port of live and preview links (src/sites/config-resolve.ts)
  'GOOGLE_OAUTH_CLIENT_ID',
  'GOOGLE_OAUTH_CLIENT_SECRET', // the owner's OAuth client of `drive to-docs` (local command)
  'ACME_EMAIL',
  'ADMIN_CHECK_TIMEOUT_MS',
  'ADMIN_DRAFTS_DIR',
  'ADMIN_HIDE_LOGIN_LINK',
  'ADMIN_LOCK_WAIT_MS',
  'ADMIN_OPERATION_TIMEOUT_MS',
  'ADMIN_PORT',
  'ADMIN_REFRESH_TIMEOUT_MS',
  'ADMIN_SYNC_TIMEOUT_MS',
  'ADMIN_TIMINGS_DIR',
  'ADMIN_TOKEN',
  'AUTH_ADAPTER',
  'AUTH_SECRET',
  'CACHE_BACKEND',
  'CACHE_SLICE_STORAGE',
  'CACHE_URL',
  'CACHE_VCL_OUTPUT',
  'CAPABILITY_CACHE_TTL_MS',
  'CLOUD_ORIGIN',
  'CONFIG',
  'CONFIG_DIR',
  'DATA_DIR',
  'DEFAULT_BRANCH',
  'DEV_LISTEN_HOST',
  'DOMAIN',
  'ENGINE_REVISION',
  'ENVIRONMENT',
  'HISTORY_DOMAIN',
  'IMAGE', // the image of this instance, for the record of a start (src/server/one-port/server-start.ts)
  'INSTANCE', // the name of this instance in `foliwake docker` (src/engine-updates/followed-image.ts)
  'NO_UPDATE_CHECK', // no check for a newer engine or command line (src/engine-updates/index.ts)
  'HISTORY_PORT',
  'HOST_LEDGER_DIR',
  'INTEGRATION_TIMINGS_DIR',
  'KEYCHAIN_SERVICE',
  'LISTEN_HOST',
  'LIVE_PORT',
  'LOCK_WAIT_MS',
  'MAIL',
  'MAIL_FROM',
  'ORIGIN_PORT',
  'OWNER_EMAIL',
  'PLUGINS',
  'PORT',
  'PREVIEW_PORT',
  'PREVIEW_SECRET',
  'PUBLIC_ORIGIN',
  'READERS',
  'READER_KEYS',
  'REMOTE',
  'RESCAN_INTERVAL_MS',
  'RESEND_API_KEY',
  'REVIEW_HOST',
  'S3_BUCKET',
  'S3_ENDPOINT',
  'S3_REGION',
  'S3_TIMEOUT_MS',
  'SERVER',
  'SLICES',
  'SITES_RECONCILE_MS',
  'SETTLE_DELAY_MS',
  'SOURCE_MIN_FREE_BYTES',
  'STATE_DIR',
  'STORAGE_BUCKET',
  'STORAGE_CREATE_BUCKETS',
  'STORAGE_ENDPOINT',
  'STORAGE_REGION',
  'STORE_CONCURRENCY',
  'TIMINGS',
  'TIMINGS_FILE',
  'TOKEN',
  'TRACE_ORIGIN_RATIO',
  'TRACE_STORE_REQUESTS',
  'TRUST_PROXY',
  'WATCH_POLLING',
  'VERIFY_EXISTING',
]);

/** Why `name` cannot be a credential variable, or null. `what` names the field in the message. */
export function credentialEnvProblem(name: unknown, what: string): string | null {
  if (typeof name !== 'string' || !NAME.test(name)) {
    const form = 'the NAME of an environment variable (upper case, digits, underscore)';
    return `${what} must be ${form}, never the secret itself`;
  }
  const own = OWN_PREFIXES.find((prefix) => name.startsWith(prefix));
  if (own) {
    const rest = name.slice(own.length);
    if (ENGINE_VARIABLES.has(rest)) {
      const advice = 'use a variable of its own, such as MYSITE_S3_ACCESS_KEY';
      return `${what}: ${name} is one of Foliwake's own variables, not a credential this file may name; ${advice}`;
    }
    if (SITE_CREDENTIAL_DEFAULTS.has(rest)) return null;
  }
  if (SYSTEM_NAMES.has(name) || SYSTEM_PREFIXES.some((prefix) => name.startsWith(prefix)))
    return `${what}: ${name} is a system variable, not a credential; use a variable of its own`;
  return null;
}

/** A source's credential: a name a configuration may hold that a plugin may also be given (reserved.ts). */
export function sourceCredentialProblem(name: unknown, what: string): string | null {
  if (typeof name !== 'string' || !NAME.test(name)) {
    return `${what} must be an environment variable name (secrets never go in this file)`;
  }
  return credentialEnvProblem(name, what) ?? reservedCredentialProblem(name, what);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every field of a site entry (as written) that names a credential variable. */
export function credentialFields(site: Record<string, unknown>): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  if (isObject(site.storage))
    for (const key of ['accessKeyEnv', 'secretKeyEnv']) out.push([`storage.${key}`, site.storage[key]]);
  out.push(['previewTokenEnv', site.previewTokenEnv]);
  if (isObject(site.cache)) {
    for (const key of ['zoneIdEnv', 'purgeTokenEnv']) out.push([`cache.${key}`, site.cache[key]]);
    if (Array.isArray(site.cache.providers)) {
      site.cache.providers.forEach((entry: unknown, i: number) => {
        if (!isObject(entry)) return;
        for (const key of ['zoneIdEnv', 'purgeTokenEnv', 'secretEnv']) {
          out.push([`cache.providers[${i}].${key}`, entry[key]]);
        }
      });
    }
  }
  return out.filter(([, value]) => value !== undefined);
}

/**
 * The problems of a site entry's credential variable names (src/sites/config.ts). A storage
 * key that is not a variable name at all gets the loader's own message; the other fields'
 * malformed names are reported by their own checks there.
 */
export function siteCredentialProblems(site: Record<string, unknown>, where: string): string[] {
  const problems: string[] = [];
  for (const [field, value] of credentialFields(site)) {
    // Never coerced: ["FOLIWAKE_TOKEN"] would read FOLIWAKE_TOKEN through env[value].
    if (typeof value !== 'string') {
      problems.push(
        `${where}: "${field}" must be the NAME of an environment variable as a string (secrets never go in this file)`,
      );
      continue;
    }
    if (!NAME.test(value)) {
      if (field.startsWith('storage.'))
        problems.push(`${where}: "${field}" must be an environment variable name (secrets never go in this file)`);
      continue;
    }
    const problem = credentialEnvProblem(value, `${where}: "${field}"`);
    if (problem) problems.push(problem);
  }
  return problems;
}
