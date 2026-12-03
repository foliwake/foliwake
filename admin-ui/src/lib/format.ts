// Time and revision formatting shared by the screens.

export function formatTime(iso: string | undefined | null): string {
  if (!iso) return 'unknown time';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** `sha256:0123456789` (algorithm and the first 10 hex digits); "none" without a revision. */
export function shortRevision(revision: string | null | undefined): string {
  if (!revision) return 'none';
  const [algo, hex] = revision.includes(':') ? revision.split(':', 2) : ['', revision];
  return `${algo ? `${algo}:` : ''}${(hex ?? '').slice(0, 10)}`;
}
