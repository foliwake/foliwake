// Settings of the git-markdown plugin: pure validation, normalization and the
// upstream binding. No I/O, no network, no secrets (credentials are not
// settings: a source names environment variables for the `token` and Google
// credentials, and the engine resolves them). The rules mirror the engine's own
// request check (repository-url.ts), so validateConfig refuses what the engine would.
import type { FieldDiagnostic } from 'foliwake/plugin-api';

import { driveImagesProblems, readDriveImages, type DriveImagesSettings } from './drive-images-settings.js';
import { CONTROL, parseRepository, providerFor, type Provider } from './repository-url.js';
import { isSafeBranch, isSafeSubfolder, normalizeSubfolder } from './safe-names.js';

export { bindingOf, canonicalRepository, providerFor, type Provider } from './repository-url.js';
export { isSafeBranch, isSafeSubfolder, normalizeSubfolder } from './safe-names.js';
export {
  DEFAULT_ART_LIBRARY,
  DEFAULT_ART_MANIFEST,
  DEFAULT_DRIVE_IMAGES_PREFIX,
  type DriveImagesSettings,
  type GoogleAuth,
} from './drive-images-settings.js';

export type GitSettings = {
  repository: string;
  branch: string;
  subfolder: string;
  provider: Provider;
  username: string | null;
  driveImages: DriveImagesSettings | null;
};

export const PROVIDERS = ['auto', 'github', 'gitlab'] as const;
const KNOWN = new Set(['repository', 'branch', 'subfolder', 'provider', 'username', 'driveImages']);

const REPOSITORY_MESSAGE = '"repository" must be the https URL of the Git repository';
const BRANCH_MESSAGE = '"branch" must be a valid Git branch name (e.g. "main")';
const USERNAME_MESSAGE = '"username" must be a non-empty user name without spaces or ":" (at most 256 characters)';
const SUBFOLDER_MESSAGE =
  '"subfolder" must be a folder inside the repository (relative, no "." or ".." segments, no backslash; ' +
  'empty for the root)';

type Fail = (field: string, message: string) => void;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isProvider = (value: unknown): value is Provider =>
  typeof value === 'string' && (PROVIDERS as readonly string[]).includes(value);

/** Problems of `repository` and, when both are valid, of the provider its host needs, through `fail`. */
function repositoryProblems(repository: unknown, requested: Provider | null, fail: Fail): void {
  if (typeof repository !== 'string' || repository === '') {
    fail('repository', REPOSITORY_MESSAGE);
    return;
  }
  const parsed = parseRepository(repository);
  if (!parsed.ok) {
    fail('repository', parsed.message);
    return;
  }
  if (requested === null) return;
  const chosen = providerFor(parsed.host, requested);
  if (!chosen.ok) fail('provider', chosen.message);
  else if (chosen.provider === 'github' && parsed.segments.length !== 2) {
    fail('repository', 'a GitHub repository is https://github.com/<owner>/<repository>');
  } else if (chosen.provider === 'gitlab' && parsed.segments.length < 2) {
    fail('repository', 'a GitLab repository is https://<host>/<namespace>/<project>');
  }
}

/** Whether `username` is unset or a usable token user name. */
function isValidUsername(username: unknown): boolean {
  if (username === undefined) return true;
  if (typeof username !== 'string' || username.length === 0 || username.length > 256) return false;
  return !CONTROL.test(username) && !/[\s:]/.test(username);
}

/** Field diagnostics for `settings` (empty = valid). Pure. */
export function settingsProblems(settings: Readonly<Record<string, unknown>>): FieldDiagnostic[] {
  const out: FieldDiagnostic[] = [];
  const fail: Fail = (field, message) => {
    out.push({ field, code: 'SOURCE_CONFIG_INVALID', message });
  };
  if (!isRecord(settings)) {
    return [{ field: 'settings', code: 'SOURCE_CONFIG_INVALID', message: '"settings" must be an object' }];
  }
  for (const key of Object.keys(settings)) {
    if (!KNOWN.has(key)) fail(key, `unknown setting "${key}"`);
  }
  const { repository, branch, subfolder, provider, username } = settings;

  const requested = provider === undefined ? 'auto' : provider;
  const providerOk = isProvider(requested);
  if (!providerOk) fail('provider', '"provider" must be "auto", "github" or "gitlab"');

  repositoryProblems(repository, providerOk ? requested : null, fail);
  if (!isSafeBranch(branch)) fail('branch', BRANCH_MESSAGE);
  if (!isValidUsername(username)) fail('username', USERNAME_MESSAGE);
  if (subfolder !== undefined && !isSafeSubfolder(subfolder)) fail('subfolder', SUBFOLDER_MESSAGE);
  if (settings.driveImages !== undefined) driveImagesProblems(settings.driveImages, fail);
  return out;
}

/** The validated settings as a typed record. Call only after settingsProblems() returned []. */
export function readSettings(settings: Readonly<Record<string, unknown>>): GitSettings {
  return {
    repository: String(settings.repository),
    branch: String(settings.branch),
    subfolder: normalizeSubfolder(typeof settings.subfolder === 'string' ? settings.subfolder : ''),
    provider: (typeof settings.provider === 'string' ? settings.provider : 'auto') as Provider,
    username: typeof settings.username === 'string' ? settings.username : null,
    driveImages: readDriveImages(settings.driveImages),
  };
}
