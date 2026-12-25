// Uploading pictures: choose or drop files, see which are copies of pictures that are there already, name them, send.
import { useRef, useState, type DragEvent } from 'react';

import type { AdminApi } from '../../api/client';
import type { CoreClient } from '../../api/core';
import { plural } from '../shared';
import { FirstUploadWarning } from './MediaStates';
import { ACCEPT } from './ReplaceDialog';
import { UploadRows } from './UploadRows';
import { HASH_NEEDS_HTTPS, canHash } from './hash-file';
import { FILES_MAX, type UploadCounts, countsOf } from './upload-rows';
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
  /** The site has no picture yet: this upload founds its catalog. */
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
        accept={ACCEPT}
        className="sr-only"
        tabIndex={-1}
        aria-label="Pictures to upload"
        onChange={(event) => {
          onFiles([...(event.target.files ?? [])]);
          event.target.value = '';
        }}
      />
      <Button type="button" variant="outline" onClick={() => input.current?.click()}>
        {hasRows ? 'Add more files' : 'Choose files'}
      </Button>
      <span className="text-muted-foreground text-xs">
        or drop them here. Still pictures: JPEG, PNG, WebP, AVIF, GIF; at most {FILES_MAX} at a time.
      </span>
    </div>
  );
}

function summary({ toSend, copies, problems, saved, waiting }: UploadCounts): string {
  const parts = [
    saved > 0 ? `${saved} saved` : '',
    toSend > 0 ? `${toSend} to send` : '',
    copies > 0 ? `${plural(copies, 'copy', 'copies')} left out` : '',
    problems > 0 ? `${problems} cannot be sent` : '',
    waiting > 0 ? `${waiting} being checked` : '',
  ];
  return parts.filter(Boolean).join(' · ');
}

/** The buttons at the foot: send, stop after this file, or close when nothing is left. */
function Foot({ upload, counts, onClose }: { upload: Upload; counts: UploadCounts; onClose: () => void }) {
  if (upload.isRunning) {
    return (
      <Button type="button" variant="outline" onClick={upload.stop}>
        Stop after this file
      </Button>
    );
  }
  const isDone = counts.saved > 0 && counts.toSend === 0;
  return (
    <>
      <Button type="button" variant={isDone ? 'default' : 'outline'} onClick={onClose}>
        {counts.saved > 0 ? 'Close' : 'Cancel'}
      </Button>
      {isDone ? null : (
        <Button type="button" disabled={counts.toSend === 0 || counts.waiting > 0} onClick={() => void upload.start()}>
          {counts.toSend === 0 ? 'Upload' : `Upload ${plural(counts.toSend, 'picture')}`}
        </Button>
      )}
    </>
  );
}

export function UploadDialog({ api, core, site, isFirst, dropped, onSaved, onClose, ...props }: UploadDialogProps) {
  const [folder, setFolder] = useState(props.folder);
  const upload = useUpload({ api, core, site }, folder, dropped, onSaved);
  const [isOverMax, setIsOverMax] = useState(false);
  const counts = countsOf(upload.rows, folder);
  const hasRows = upload.rows.length > 0;
  function add(files: File[]) {
    const room = FILES_MAX - upload.rows.length;
    setIsOverMax(files.length > room);
    void upload.add(files.slice(0, room));
  }
  // While files are sent, closing would hide what becomes of them.
  const close = () => (upload.isRunning ? upload.stop() : onClose());
  return (
    <Modal
      title="Upload pictures"
      onClose={close}
      wide
      testId="media-upload"
      footer={<Foot upload={upload} counts={counts} onClose={onClose} />}
    >
      {isFirst && counts.saved === 0 ? <FirstUploadWarning /> : null}
      {canHash() ? (
        <DropZone onFiles={add} hasRows={hasRows} />
      ) : (
        <Note title="No uploads here." warning>
          {HASH_NEEDS_HTTPS}
        </Note>
      )}
      {isOverMax ? (
        <Note title={`At most ${FILES_MAX} files at a time.`} warning>
          The others were left out.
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
          <p role="status" className="text-muted-foreground text-xs" data-testid="upload-summary">
            {summary(counts)}
          </p>
        </>
      ) : null}
      {upload.planProblem ? (
        <Note title="Copies could not be looked for." warning>
          {upload.planProblem}{' '}
          <button type="button" className={textButtonClass} onClick={upload.retryPlan}>
            Try again
          </button>
        </Note>
      ) : null}
    </Modal>
  );
}
