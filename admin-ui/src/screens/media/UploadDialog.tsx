// Uploading pictures and other files: choose or drop files, see which are there already, name them, send.
import { useRef, useState, type DragEvent } from 'react';

import type { AdminApi } from '../../api/client';
import type { CoreClient } from '../../api/core';
import { plural } from '../shared';
import { useHold } from '../../shell/leave-guard';
import { FirstVideoNote } from './FirstVideoNote';
import { FirstUploadWarning } from './MediaStates';
import { UploadRows } from './UploadRows';
import { HASH_NEEDS_HTTPS, canHash } from './hash-file';
import { heardOf } from './row-words';
import { FILES_MAX, type UploadCounts, countsOf, isPartlySent, nounOfRow, pathOf, verdictOf } from './upload-rows';
import { useFirstVideo } from './use-first-video';
import { useHeard } from './use-heard';
import { useKeptFocus } from './use-kept-focus';
import { type Upload, useUpload } from './use-upload';

import { TextField } from '@/components/fields';
import { Modal } from '@/components/modal';
import { Note } from '@/components/note';
import { Button } from '@/components/ui/button';
import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

interface UploadDialogProps {
  api: AdminApi;
  core: CoreClient;
  site: string;
  folder: string;
  /** The site has no file yet: this upload founds its catalog. */
  isFirst: boolean;
  /** Files dropped on the screen. */
  dropped: File[];
  onSaved: () => void;
  onClose: () => void;
}

function DropZone({ onFiles, hasRows }: { onFiles: (files: File[]) => void; hasRows: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [isOver, setIsOver] = useState(false);
  function drop(event: DragEvent) {
    event.preventDefault();
    setIsOver(false);
    onFiles([...event.dataTransfer.files]);
  }
  return (
    <div
      className={cn(
        'grid justify-items-center gap-2 rounded-lg border border-dashed text-center',
        hasRows ? 'p-3' : 'p-8',
        isOver && 'border-primary bg-accent/60',
      )}
      onDragOver={(event) => {
        event.preventDefault();
        setIsOver(true);
      }}
      onDragLeave={() => setIsOver(false)}
      onDrop={drop}
    >
      <input
        ref={input}
        type="file"
        multiple
        className="sr-only"
        tabIndex={-1}
        aria-label="Files to upload"
        onChange={(event) => {
          onFiles([...(event.target.files ?? [])]);
          event.target.value = '';
        }}
      />
      <Button type="button" variant="outline" onClick={() => input.current?.click()}>
        {hasRows ? 'Add more files' : 'Choose files'}
      </Button>
      <span className="text-muted-foreground text-xs">
        or drop them here, at most {FILES_MAX} at a time: still pictures (JPEG, PNG, WebP, AVIF, GIF, SVG), recordings,
        videos and any other file.
      </span>
    </div>
  );
}

function summary({ toSend, copies, problems, saved, leaving, sending, waiting }: UploadCounts): string {
  const parts = [
    saved > 0 ? `${saved} saved` : '',
    sending > 0 ? `${sending} being sent` : '',
    toSend > 0 ? `${toSend} to send` : '',
    copies > 0 ? `${plural(copies, 'copy', 'copies')} left out` : '',
    problems > 0 ? `${problems} cannot be sent` : '',
    leaving > 0 ? `${leaving} to be left out` : '',
    waiting > 0 ? `${waiting} being checked` : '',
  ];
  return parts.filter(Boolean).join(' · ');
}

/** What closing the dialog now would lose or hide. */
function holdOf(upload: Upload, { toSend, waiting }: UploadCounts): string | null {
  if (upload.isRunning) return 'Files are being sent. Leaving stops the upload after the one that is being saved.';
  if (upload.rows.some(({ state }) => state.kind === 'unknown')) {
    return 'It is not known yet whether a file was saved. If you leave now, look for it before you upload it again.';
  }
  if (upload.rows.some(isPartlySent)) {
    return 'A file is sent in part. The server keeps that for a while: choose the same file again to go on.';
  }
  return toSend + waiting > 0 ? 'The files you chose are not all sent.' : null;
}

/** The buttons at the foot: send, stop after this file, or close when nothing is left. */
interface FootProps {
  upload: Upload;
  counts: UploadCounts;
  /** Something is being found out that is said before anything is sent. */
  isHeld: boolean;
  onClose: () => void;
}

function Foot({ upload, counts, isHeld, onClose }: FootProps) {
  if (upload.isRunning) {
    return (
      <Button type="button" variant="outline" onClick={upload.stop}>
        Stop
      </Button>
    );
  }
  const isDone = counts.saved > 0 && counts.toSend === 0;
  const noun = upload.rows.every((row) => nounOfRow(row) === 'picture') ? 'picture' : 'file';
  return (
    <>
      <Button type="button" variant={isDone ? 'default' : 'outline'} onClick={onClose}>
        {counts.saved > 0 ? 'Close' : 'Cancel'}
      </Button>
      {isDone ? null : (
        <Button
          type="button"
          disabled={counts.toSend === 0 || counts.waiting > 0 || isHeld}
          onClick={() => void upload.start()}
        >
          {counts.toSend === 0 ? 'Upload' : `Upload ${plural(counts.toSend, noun)}`}
        </Button>
      )}
    </>
  );
}

export function UploadDialog({ api, core, site, isFirst, dropped, onSaved, onClose, ...props }: UploadDialogProps) {
  const [folder, setFolder] = useState(props.folder);
  const upload = useUpload({ api, core, site }, folder, dropped, onSaved);
  const counts = countsOf(upload.rows, folder);
  const hasRows = upload.rows.length > 0;
  const video = useFirstVideo(core, site, upload.rows);
  const { leave } = useHold(holdOf(upload, counts), upload.stop);
  const close = () => leave(onClose);
  const inside = useRef<HTMLParagraphElement>(null);
  useKeptFocus(inside);
  const words = upload.rows.map((row): [number, string] => {
    return [row.key, heardOf(row, verdictOf(row, upload.rows, folder), pathOf(row, folder))];
  });
  const heard = useHeard(new Map(words));
  return (
    <Modal
      title="Upload files"
      onClose={close}
      wide
      testId="media-upload"
      footer={
        <div className="contents" data-foot="">
          <Foot upload={upload} counts={counts} isHeld={video === 'asking'} onClose={close} />
        </div>
      }
    >
      <p ref={inside} role="status" className="sr-only" data-testid="upload-heard">
        {heard}
      </p>
      {isFirst && counts.saved === 0 ? <FirstUploadWarning /> : null}
      <FirstVideoNote video={video} />
      {canHash() ? (
        <DropZone onFiles={(files) => void upload.add(files)} hasRows={hasRows} />
      ) : (
        <Note title="No uploads here." warning>
          {HASH_NEEDS_HTTPS}
        </Note>
      )}
      {upload.leftOut > 0 ? (
        <Note title={`At most ${FILES_MAX} files at a time.`} warning>
          {plural(upload.leftOut, 'file was', 'files were')} left out.
        </Note>
      ) : null}
      {hasRows ? (
        <>
          <TextField
            label="Folder"
            name="folder"
            value={folder}
            mono
            readOnly={upload.isRunning}
            placeholder="ge/signs"
            help="The first part of every path. Leave it empty for no folder."
            onChange={(next) => setFolder(next.trim())}
          />
          <UploadRows upload={upload} folder={folder} />
          <p className="text-muted-foreground text-xs" data-testid="upload-summary">
            {summary(counts)}
          </p>
          {upload.rows.some((row) => nounOfRow(row) === 'file') ? (
            <p className="text-muted-foreground text-xs">
              Anybody who has the address can download a file that is no picture, once a page that links it is
              published.
            </p>
          ) : null}
        </>
      ) : null}
      {upload.planProblem ? (
        <Note title="The server could not be asked about the files." warning>
          {upload.planProblem}{' '}
          <button type="button" className={textButtonClass} onClick={upload.retryPlan}>
            Try again
          </button>
        </Note>
      ) : null}
    </Modal>
  );
}
