// What Media shows in place of the pictures: nothing there yet, nothing that fits, loading, and why it cannot be read.
import { CloudOff, ShieldAlert } from 'lucide-react';

import { KINDS } from './file-kind';
import type { Failure } from './use-answer';
import { type MediaFilter, isWhole } from './use-media';

import { EmptyState } from '@/components/empty-state';
import { ICON } from '@/components/icons';
import { Note } from '@/components/note';
import { Button } from '@/components/ui/button';
import { codeClass, noticeBlockClass, textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

/** Said before the first picture is there: what the site can then not do any more. */
export function FirstUploadWarning() {
  return (
    <Note title="The first upload is a decision." warning>
      It starts the site’s media catalog. The storage of a site with a catalog cannot be reset yet, and it cannot be
      moved to another place yet. A picture can be put in the trash, and not be deleted for good yet.
    </Note>
  );
}

export function NoPictures({ onUpload }: { onUpload: (() => void) | null }) {
  return (
    <section className={cn(noticeBlockClass, 'justify-items-start gap-4 p-6')} data-testid="media-empty">
      <ICON.media className="text-primary size-8" aria-hidden="true" />
      <div className="grid gap-1">
        <h2 className="text-lg font-semibold">No pictures yet</h2>
        <p className="text-muted-foreground max-w-prose">
          Pictures and other files you upload here get a name and keep every version. The originals of pictures stay
          private.
        </p>
      </div>
      <FirstUploadWarning />
      {onUpload ? (
        <Button type="button" onClick={onUpload}>
          <ICON.publish aria-hidden="true" />
          Upload files
        </Button>
      ) : null}
    </section>
  );
}

/** One of what the filter looks for: a video, a recording; without a kind a picture, and on no page any file. */
function nounOfFilter({ kind, onNoPage }: MediaFilter): string {
  if (kind === '') return onNoPage ? 'file' : 'picture';
  return KINDS[kind]?.[0].toLowerCase() ?? 'file';
}

/** Why the list is empty. That nothing lacks an alt text is good news, and said as such. */
export function emptyText(filter: MediaFilter): string {
  const { withoutAlt, isTrash, folder, kind, tag, text } = filter;
  const isNarrowed = [folder, kind, tag, text].some((value) => value !== '');
  if (isTrash)
    return isNarrowed || withoutAlt ? `No ${nounOfFilter(filter)} in the trash fits.` : 'The trash is empty.';
  if (!withoutAlt)
    return isNarrowed
      ? `No ${nounOfFilter(filter)} fits.`
      : 'No picture here now. Pictures put in the trash are there.';
  if (isNarrowed) return 'None of the pictures that fit is without an alt text.';
  return 'Nothing left to describe: every picture has an alt text or is marked as decoration.';
}

export function NothingFits({ filter, onClear }: { filter: MediaFilter; onClear: () => void }) {
  return (
    <EmptyState icon={ICON.noMatch} testId="media-no-match">
      {emptyText(filter)}{' '}
      {isWhole(filter) ? null : (
        <button type="button" className={textButtonClass} onClick={onClear}>
          Show all {filter.kind === '' && !filter.onNoPage ? 'pictures' : 'files'}
        </button>
      )}
    </EmptyState>
  );
}

const ROWS = [0, 1, 2, 3, 4, 5];

export function LoadingPictures({ text = 'Loading pictures…' }: { text?: string }) {
  return (
    <div className="bg-card rounded-xl border" role="status" data-testid="media-loading">
      <span className="sr-only">{text}</span>
      {ROWS.map((row) => (
        <div key={row} className="flex items-center gap-3 border-b px-3 py-2 last:border-0" aria-hidden="true">
          <span className="bg-muted h-11 w-16 rounded-md motion-safe:animate-pulse" />
          <span className="bg-muted h-4 w-40 rounded motion-safe:animate-pulse" />
        </div>
      ))}
    </div>
  );
}

/** The catalog itself is stopped: reading again cannot help. */
const STOPPED: ReadonlySet<string> = new Set(['CATALOG_INTEGRITY', 'CATALOG_ROOT_UNSUPPORTED', 'CATALOG_ROOT_CHANGED']);
const FORBIDDEN: ReadonlySet<string> = new Set(['ROLE_FORBIDS', 'FORBIDDEN', 'KEY_FORBIDS']);

function failureText({ code, message }: Failure): { title: string; text: string; again: boolean } {
  if (FORBIDDEN.has(code)) {
    const text = 'Your account has no right to see the pictures of this site. Ask an admin of your organisation.';
    return { title: 'This account cannot open Media', text, again: false };
  }
  if (STOPPED.has(code)) {
    const text = `${message} Nothing was changed, and live pages are not affected.`;
    return { title: 'Media is stopped to protect your data', text, again: false };
  }
  return { title: 'Media cannot be read right now', text: message, again: true };
}

/** `onRetry` null: the way to try again is beside it. */
export function MediaFailed({ failure, onRetry }: { failure: Failure; onRetry: (() => void) | null }) {
  const { title, text, again } = failureText(failure);
  const Icon = again ? CloudOff : ShieldAlert;
  return (
    <section className={cn(noticeBlockClass, 'justify-items-start p-6')} role="alert" data-testid="media-failed">
      <Icon className={cn('size-8', again ? 'text-warning' : 'text-destructive')} aria-hidden="true" />
      <h2 className="text-lg font-semibold">{title}</h2>
      <p className="text-muted-foreground max-w-prose">{text}</p>
      <p className="text-muted-foreground text-xs">
        Code <code className={codeClass}>{failure.code}</code>
      </p>
      {again && onRetry ? (
        <Button type="button" variant="outline" onClick={onRetry}>
          Try again
        </Button>
      ) : null}
    </section>
  );
}
