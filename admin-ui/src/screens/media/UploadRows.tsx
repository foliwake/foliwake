// The files of an upload, one row each: the picture or the type of the file, its name, and what becomes of it.
import { CircleAlert, CircleCheck, Copy, X } from 'lucide-react';

import { formatBytes } from '../storage/summary-texts';
import { FileMark, LocalPicture } from './Thumb';
import { downloadForm } from './file-form';
import { type Tone, saidOf } from './row-words';
import {
  type UploadRow,
  type Verdict,
  isFixed,
  isAddedAsPicture,
  isPartlySent,
  nounOfRow,
  pathOf,
  verdictOf,
} from './upload-rows';
import type { Upload } from './use-upload';

import { Spinner } from '@/components/spinner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

function StateIcon({ tone }: { tone: Tone }) {
  if (tone === 'busy') return <Spinner className="size-4" />;
  if (tone === 'ok') return <CircleCheck className="text-success size-4 shrink-0" aria-hidden="true" />;
  if (tone === 'copy') return <Copy className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />;
  if (tone === 'problem') return <CircleAlert className="text-warning size-4 shrink-0" aria-hidden="true" />;
  return null;
}

interface RowProps {
  row: UploadRow;
  verdict: Verdict;
  upload: Upload;
}

function KeepCopy({ row, verdict, upload }: RowProps) {
  const isCopy = verdict.kind === 'copy' || verdict.kind === 'twin';
  if (!isCopy && !row.isKept) return null;
  return (
    <label className="flex w-fit items-center gap-2 text-xs pointer-coarse:min-h-11">
      <Checkbox
        checked={row.isKept}
        disabled={upload.isRunning}
        onChange={(event) => upload.keep(row.key, event.target.checked)}
      />
      Keep it as a separate {nounOfRow(row)}
    </label>
  );
}

const FACE = 'h-14 w-18 shrink-0 rounded-md';

function RowFace({ row }: Pick<RowProps, 'row'>) {
  const { file } = row;
  if (isAddedAsPicture(row)) return <LocalPicture file={file} alt="" className={FACE} />;
  const { ext, original = null } = downloadForm(file.name);
  return <FileMark version={{ ext, original }} className={FACE} />;
}

/** How far a large file is, read or sent. The words beside it say it too. */
function Share({ row, isBusy }: { row: UploadRow; isBusy: boolean }) {
  if (row.share === null || row.share === 1 || !isBusy) return null;
  return (
    <span className="bg-muted h-1.5 overflow-hidden rounded-full" aria-hidden="true">
      <span className="bg-primary block h-full" style={{ width: `${row.share * 100}%` }} />
    </span>
  );
}

function AsDownload({ row, upload }: Pick<RowProps, 'row' | 'upload'>) {
  return (
    <button
      type="button"
      className={cn(textButtonClass, 'w-fit text-xs pointer-coarse:min-h-11')}
      aria-label={`Add it unchecked, only to be downloaded: ${row.file.name}`}
      onClick={() => upload.asDownload(row)}
    >
      Add it unchecked, only to be downloaded
    </button>
  );
}

function KeepAfterAll({ row, upload }: Pick<RowProps, 'row' | 'upload'>) {
  return (
    <button
      type="button"
      className={cn(textButtonClass, 'w-fit text-xs pointer-coarse:min-h-11')}
      aria-label={`Keep it: ${row.file.name}`}
      onClick={() => upload.keepAfterAll(row.key)}
    >
      Keep it
    </button>
  );
}

function Row({ row, verdict, upload, path }: RowProps & { path: string }) {
  const { tone, text, offersDownload } = saidOf(row, verdict, path);
  const isOpen = !isFixed(row) && row.leaving !== 'asked';
  const canName = row.unusable === null && row.state.kind !== 'saved';
  return (
    <li
      className="flex items-start gap-3 border-b py-3 outline-none last:border-0"
      data-row={row.key}
      tabIndex={-1}
      data-file={row.file.name}
      data-verdict={verdict.kind}
    >
      <RowFace row={row} />
      <div className="grid min-w-0 flex-1 gap-1.5">
        {canName ? (
          <Input
            className="h-8 font-mono text-xs pointer-coarse:h-11"
            aria-label={`Name of ${row.file.name}`}
            aria-invalid={verdict.kind === 'name' || undefined}
            value={row.name}
            disabled={!isOpen || upload.isRunning}
            onChange={(event) => upload.rename(row.key, event.target.value.trim())}
          />
        ) : null}
        <span className="text-muted-foreground text-xs wrap-anywhere">
          {row.file.name} · {formatBytes(row.file.size)}
        </span>
        <span className="flex items-start gap-1.5 text-xs wrap-anywhere">
          <StateIcon tone={tone} />
          {text}
        </span>
        <Share row={row} isBusy={tone === 'busy'} />
        {offersDownload && isOpen && !upload.isRunning ? <AsDownload row={row} upload={upload} /> : null}
        {isOpen && !upload.isRunning && row.leaving !== null ? <KeepAfterAll row={row} upload={upload} /> : null}
        {isOpen && !upload.isRunning && isPartlySent(row) ? (
          <span className="text-muted-foreground text-xs">
            Leaving it out also ends the upload of this file in your other tabs.
          </span>
        ) : null}
        {isOpen ? <KeepCopy row={row} verdict={verdict} upload={upload} /> : null}
      </div>
      {isOpen && !upload.isRunning ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={`Leave out ${row.file.name}`}
          onClick={() => void upload.remove(row)}
        >
          <X aria-hidden="true" />
        </Button>
      ) : null}
    </li>
  );
}

export function UploadRows({ upload, folder }: { upload: Upload; folder: string }) {
  return (
    <ul
      className="max-h-[45dvh] overflow-y-auto border-y outline-none"
      aria-label="Files"
      tabIndex={-1}
      data-rows=""
      data-testid="upload-rows"
    >
      {upload.rows.map((row) => (
        <Row
          key={row.key}
          row={row}
          verdict={verdictOf(row, upload.rows, folder)}
          upload={upload}
          path={pathOf(row, folder)}
        />
      ))}
    </ul>
  );
}
