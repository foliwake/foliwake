// The site setting `codeRelease`: what the production
// deploy (`code deploy`) does with new frontend code once every page is rebuilt against it. `auto`
// releases it when its automatic checks pass (merge to main = release); `manual` leaves it waiting in
// preview for Release. Absent = `auto`, for new and existing sites.

export type CodeReleaseMode = 'auto' | 'manual';
export const CODE_RELEASE_MODES: readonly CodeReleaseMode[] = ['auto', 'manual'];
export const DEFAULT_CODE_RELEASE: CodeReleaseMode = 'auto';

/** The problems of a site entry's `codeRelease` (none when absent). */
export function codeReleaseProblems(value: unknown): string[] {
  return value === undefined || CODE_RELEASE_MODES.includes(value as CodeReleaseMode) ? [] : ['"codeRelease" must be "auto" or "manual"'];
}
