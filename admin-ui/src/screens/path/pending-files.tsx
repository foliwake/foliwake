// The waiting files of card 1 of the path strip (design 2026-11-13 §2): up to three on a desktop,
// the rest in a disclosure; on a phone the whole list in one. Editor names are plain text (§5).
import type { PendingChange } from '../../api/types';
import { whenPrepared } from '../shared';

/** «14:21»: the local time of an ISO instant ('' when unknown). */
export const time = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
};

/** «14:21 · Anna»: when (today: the time; else the day) and the editor's display name (plain text). */
function editedLine(change: Pick<PendingChange, 'modifiedAt' | 'modifiedBy'>): string {
  const day = change.modifiedAt ? whenPrepared(change.modifiedAt) : '';
  const today = day.startsWith('today at ');
  const when = today ? time(change.modifiedAt) : day;
  return [when, change.modifiedBy?.name ?? ''].filter(Boolean).join(' · ');
}

const KIND: Record<PendingChange['kind'], string> = {
  changed: '',
  new: 'new',
  removed: 'removed',
  unknown: 'checked at the fetch',
};

type WaitingFile = PendingChange & { source?: string };

/** Source ID → display name; set when the strip shows several sources (each file then names its source). */
type SourceNames = ReadonlyMap<string, string> | null;

function SourceTag({ file, names }: { file: WaitingFile; names: SourceNames }) {
  const name = file.source ? names?.get(file.source) : undefined;
  if (!name) return null;
  return (
    <span className="text-muted-foreground shrink-0 truncate" data-testid="pending-file-source">
      {name}
    </span>
  );
}

function FileRow({ change, names }: { change: WaitingFile; names: SourceNames }) {
  const name = change.path.split('/').pop() || change.path;
  const edited = editedLine(change);
  return (
    <li className="flex min-w-0 items-baseline gap-2 text-xs" data-pending-file={change.path} data-kind={change.kind}>
      <span className="truncate font-mono" title={change.path}>
        {name}
      </span>
      {change.table ? <span className="text-muted-foreground shrink-0">(table)</span> : null}
      {KIND[change.kind] ? <span className="text-muted-foreground shrink-0">({KIND[change.kind]})</span> : null}
      <SourceTag file={change} names={names} />
      {edited ? <span className="text-muted-foreground ml-auto shrink-0 truncate">{edited}</span> : null}
    </li>
  );
}

const fileKey = (f: WaitingFile) => `${f.source ?? ''}-${f.nativeId}-${f.kind}`;

/** Up to three files, the rest in a disclosure; on a phone the whole list is in one («Show files (N)»). */
export function FileList({ files, sourceNames = null }: { files: readonly WaitingFile[]; sourceNames?: SourceNames }) {
  if (files.length === 0) return null;
  const first = files.slice(0, 3);
  const rest = files.slice(3);
  return (
    <>
      <ul className="hidden min-w-0 gap-0.5 md:grid" data-testid="pending-files">
        {first.map((f) => (
          <FileRow key={fileKey(f)} change={f} names={sourceNames} />
        ))}
        {rest.length ? (
          <li>
            <details className="text-xs">
              <summary className="text-muted-foreground hover:text-foreground cursor-pointer">
                + {rest.length} more
              </summary>
              <ul className="mt-1 grid max-h-48 gap-0.5 overflow-y-auto">
                {rest.map((f) => (
                  <FileRow key={fileKey(f)} change={f} names={sourceNames} />
                ))}
              </ul>
            </details>
          </li>
        ) : null}
      </ul>
      <details className="text-xs md:hidden" data-testid="pending-files-mobile">
        <summary className="text-muted-foreground hover:text-foreground min-h-11 cursor-pointer py-3">
          Show files ({files.length})
        </summary>
        <ul className="grid max-h-64 gap-1 overflow-y-auto">
          {files.map((f) => (
            <FileRow key={fileKey(f)} change={f} names={sourceNames} />
          ))}
        </ul>
      </details>
    </>
  );
}
