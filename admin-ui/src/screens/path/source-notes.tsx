// The small print of the strip's Sources station (moved from the former PathStrip card 1): the per-source
// rows with 2+ sources, the waiting files, the sources that answered with a problem (an alert when access was
// lost or the source is unreachable), and «checked at … · Check now».
import type { ReactNode } from 'react';

import { siteHash } from '../../routes';
import { plural } from '../shared';
import { cliPushLine } from '../sources/cli-push';
import type { SourceRow } from './path-state';
import { FileList, time } from './pending-files';
import { SourceRows, plainReason } from './SourceRows';
import type { PathStripProps } from './strip-props';

import { Spinner } from '@/components/spinner';
import { linkClass, textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

type Note = PathStripProps['one']['notes'][number];

/** Source ID → display name for the file list's labels, or null when there are no rows (one source). */
const rowNames = (rows: SourceRow[] | null) => (rows ? new Map(rows.map((row) => [row.id, row.name])) : null);

function unsupportedText(props: PathStripProps, note: Note): string | null {
  const source = props.site.sources.find((s) => s.id === note.source);
  if (note.code === 'WORKING_FOLDER') return 'Local folder: read when the preview is prepared';
  if (note.code === 'CLI_PUSH') return cliPushLine(source);
  if (note.code === 'DISABLED') return null;
  return `Pending edits cannot be checked for ${source?.displayName ?? note.source}; a fetch reads the whole source.`;
}

/** One source's problem in a line: lost access, unreachable, or why it cannot be checked. */
function NoteLine({ props, note, short }: { props: PathStripProps; note: Note; short: string }) {
  const { site } = props;
  const name = site.sources.find((s) => s.id === note.source)?.displayName ?? note.source;
  const who = site.sources.length > 1 ? `${name}: ` : '';
  if (note.kind === 'access') {
    return (
      <p role="alert" className="text-destructive text-xs" data-testid="pending-access">
        {who}Access to the folder was lost ({note.code}). Check the credentials in{' '}
        <a className={linkClass} href={siteHash(site.id, 'sources', note.source)}>
          Sources
        </a>
        .
      </p>
    );
  }
  if (note.kind === 'unreachable') {
    const reason = note.reason ? plainReason(note.reason) : note.code;
    return (
      <p role="alert" className="text-warning text-xs" data-testid="pending-unreachable">
        {who}
        {short === 'Drive' ? 'Drive' : name} is unreachable: {reason}.
        {props.checkedAt ? ` Showing data from ${time(props.checkedAt)}.` : ''}
        {note.retryAfterMs ? ` Checked again in ${Math.ceil(note.retryAfterMs / 1000)} s.` : ''}
      </p>
    );
  }
  if (note.kind !== 'unsupported') return null;
  const text = unsupportedText(props, note);
  if (!text) return null;
  const prefix = site.sources.length > 1 && note.code !== 'WORKING_FOLDER' && note.code !== 'CLI_PUSH' ? '' : who;
  return (
    <p className="text-muted-foreground text-xs" data-testid="pending-unsupported">
      {prefix}
      {text}
    </p>
  );
}

/** «checked at 09:45 · Check now» (Retry after a failed check). */
function CheckedLine({ props }: { props: PathStripProps }) {
  const { one } = props;
  // Pages sent from a project folder show up by themselves: there is nothing to check.
  if (!props.checkError && one.notes.length > 0 && one.notes.every((n) => n.code === 'CLI_PUSH')) return null;
  const failed = props.checkError || one.notes.some((n) => n.kind === 'unreachable');
  let when: ReactNode = null;
  if (props.checking && one.state !== 'checking') {
    when = (
      <>
        <Spinner className="size-3" /> checking…
      </>
    );
  } else if (props.checkedAt) when = <>Checked {time(props.checkedAt)} ·</>;
  return (
    <p className="text-muted-foreground flex flex-wrap items-center gap-x-1 text-sm" data-testid="pending-checked">
      {when}
      {!props.checking ? (
        <button
          type="button"
          className={cn(textButtonClass, 'min-h-6')}
          onClick={props.onCheck}
          data-testid="check-now"
        >
          {failed ? 'Retry' : 'Check now'}
        </button>
      ) : null}
    </p>
  );
}

export function SourceNotes({ props, short }: { props: PathStripProps; short: string }) {
  const { one, rows } = props;
  const ownLines = one.notes.filter((note) => !rows?.some((row) => row.id === note.source));
  return (
    <div className="grid gap-1">
      <CheckedLine props={props} />
      <SourceRows site={props.site} rows={rows} />
      {one.counts.unknown > 0 && one.state !== 'running' ? (
        <p className="text-muted-foreground text-xs" data-testid="pending-unknown">
          {plural(one.counts.unknown, 'file')} not compared: known after the fetch
        </p>
      ) : null}
      {one.state !== 'running' ? <FileList files={one.files} sourceNames={rowNames(rows)} /> : null}
      {one.fetchedElsewhere ? (
        <p className="text-xs" data-testid="fetched-elsewhere">
          Fetched {props.fetchedAt ? `at ${time(props.fetchedAt)} ` : ''}by the CLI; the preview is still older
        </p>
      ) : null}
      {ownLines.map((note) => (
        <NoteLine key={note.source} props={props} note={note} short={short} />
      ))}
      {props.checkError && one.state !== 'running' ? (
        <p role="alert" className="text-warning text-xs" data-testid="pending-error">
          {short === 'Drive' ? 'Drive' : 'The source'} could not be checked: {props.checkError}.
          {props.checkedAt ? ` Showing data from ${time(props.checkedAt)}.` : ''}
        </p>
      ) : null}
    </div>
  );
}
