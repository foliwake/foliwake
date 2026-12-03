// Plain times for the screens. Pure (no React), so node tests can run what uses it.
import { formatTime } from '@/lib/format';

/** "today at 14:32", "yesterday at 09:10", else the full date. */
export function whenPrepared(iso: string | null | undefined): string {
  if (!iso) return 'at an unknown time';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const time = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((day(new Date()) - day(date)) / 86_400_000);
  if (diff === 0) return `today at ${time}`;
  if (diff === 1) return `yesterday at ${time}`;
  return `on ${formatTime(iso)}`;
}
