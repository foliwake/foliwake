// The files of an upload, one row each: the picture, its name, and what becomes of it.
import { CircleAlert, CircleCheck, Copy, X } from 'lucide-react';

import { formatBytes } from '../storage/summary-texts';
import { LocalPicture } from './Thumb';
import { type UploadRow, type Verdict, isFixed, pathOf, verdictOf } from './upload-rows';
import type { Upload } from './use-upload';

import { Spinner } from '@/components/spinner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';

type Tone = 'busy' | 'ok' | 'copy' | 'problem' | 'plain';

interface Said {
  tone: Tone;
  text: string;
}

const COPY_TEXT = (path: string | null) =>
  path === null ? 'This picture is in the catalog already.' : `The same picture as ${path}, which is used instead.`;

function verdictText(verdict: Verdict): Said {
  switch (verdict.kind) {
    case 'reading':
      return { tone: 'busy', text: 'Reading the file…' };
    case 'checking':
      return { tone: 'busy', text: 'Looking for copies…' };
    case 'send':
      return { tone: 'plain', text: 'New picture' };
    case 'here':
      return { tone: 'copy', text: `Already here${verdict.path ? `, as ${verdict.path}` : ''}. It is not sent.` };
    case 'copy':
      return { tone: 'copy', text: COPY_TEXT(verdict.path) };
    case 'twin':
      return { tone: 'copy', text: `The same picture as ${verdict.fileName} in this upload. It is not sent.` };
    default:
      return { tone: 'problem', text: verdict.message };
  }
}

function saidOf(row: UploadRow, verdict: Verdict, path: string): Said {
  const { state } = row;
  switch (state.kind) {
    case 'storing':
      return { tone: 'busy', text: 'Sending the file…' };
    case 'sending':
      return { tone: 'busy', text: 'Saving. It can no longer be stopped.' };
    case 'saved':
      return { tone: 'ok', text: `Saved as ${path}` };
    case 'unknown':
      return { tone: 'problem', text: `Not known yet whether it was saved as ${path}: ${state.message}` };
    case 'refused':
      return isJudged(verdict) ? verdictText(verdict) : { tone: 'problem', text: `Not saved: ${state.message}` };
    default:
      return verdictText(verdict);
  }
}

/** Whether the newest verdict says more of a refused row than its refusal. */
const isJudged = ({ kind }: Verdict): boolean => kind !== 'send' && kind !== 'checking';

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
      Keep it as a separate picture
    </label>
  );
}

function Row({ row, verdict, upload, path }: RowProps & { path: string }) {
  const { tone, text } = saidOf(row, verdict, path);
  const isOpen = !isFixed(row);
  const canName = row.unusable === null && row.state.kind !== 'saved';
  return (
    <li
      className="flex items-start gap-3 border-b py-3 last:border-0"
      data-file={row.file.name}
      data-verdict={verdict.kind}
    >
      <LocalPicture file={row.file} alt="" className="h-14 w-18 shrink-0 rounded-md" />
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
        {isOpen ? <KeepCopy row={row} verdict={verdict} upload={upload} /> : null}
      </div>
      {isOpen && !upload.isRunning ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={`Leave out ${row.file.name}`}
          onClick={() => upload.remove(row.key)}
        >
          <X aria-hidden="true" />
        </Button>
      ) : null}
    </li>
  );
}

export function UploadRows({ upload, folder }: { upload: Upload; folder: string }) {
  return (
    <ul className="max-h-[45dvh] overflow-y-auto border-y" data-testid="upload-rows">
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
