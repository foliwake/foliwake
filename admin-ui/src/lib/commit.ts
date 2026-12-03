// Commits of the site's frontend code: the short form, and a link on a GitHub/GitLab-style https
// repository (Frontend and Overview show live's commit the same way).

/** The full commit of a source revision (`git:<sha>`), or null. */
export const fullSha = (revision: string | null | undefined): string | null =>
  revision ? revision.replace(/^git:/, '') : null;

/** The seven-character form of a source revision, or null. */
export const shortSha = (revision: string | null | undefined): string | null => fullSha(revision)?.slice(0, 7) ?? null;

/** The commit's page on an https repository (null for any other repository identity, or no commit). */
export function commitUrl(revision: string | null | undefined, repository: string | null | undefined): string | null {
  const full = fullSha(revision);
  const isWebRepository = Boolean(repository && /^https:\/\/[^\s]+$/.test(repository));
  if (!full || !repository || !isWebRepository) return null;
  return `${repository.replace(/\.git$/, '').replace(/\/$/, '')}/commit/${full}`;
}
