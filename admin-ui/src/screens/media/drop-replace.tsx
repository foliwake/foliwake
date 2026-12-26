// A file dropped on the open details of a picture: it is offered as the next version, and nothing is saved before the
// person has seen both. Only one file can replace a picture.
import { useState, type DragEvent, type ReactNode } from 'react';

import { useDraggedFiles } from './use-file-drag';

import { ICON } from '@/components/icons';
import { Note } from '@/components/note';
import { cn } from '@/lib/utils';

/** The window beside the details is not theirs: a file dropped there is a new picture. */
function isInside(element: HTMLElement, { clientX: x, clientY: y }: { clientX: number; clientY: number }): boolean {
  const box = element.getBoundingClientRect();
  return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
}

const hasFiles = ({ dataTransfer }: DragEvent): boolean => dataTransfer.types.includes('Files');

export interface DropTarget {
  onDragOver: (event: DragEvent<HTMLElement>) => void;
  onDrop: (event: DragEvent<HTMLElement>) => void;
}

/** Takes files that are dropped inside the element, so that nothing around it does. */
export function dropTarget(onFiles: (files: File[]) => void): DropTarget {
  const isMine = (event: DragEvent<HTMLElement>) => hasFiles(event) && isInside(event.currentTarget, event);
  return {
    onDragOver(event) {
      if (isMine(event)) event.preventDefault();
    },
    onDrop(event) {
      if (!isMine(event)) return;
      event.preventDefault();
      event.stopPropagation();
      onFiles([...event.dataTransfer.files]);
    },
  };
}

/** `onFile`: opens the replacement with the file. */
export function useDropReplace(onFile: (file: File) => void) {
  const [tooMany, setTooMany] = useState(0);
  const take = (files: File[]) => {
    setTooMany(files.length > 1 ? files.length : 0);
    const [file] = files;
    if (file && files.length === 1) onFile(file);
  };
  return { target: dropTarget(take), take, tooMany, clear: () => setTooMany(0) };
}

interface AboveProps {
  /** What the dialog does with files; null: nothing. */
  onFiles: ((files: File[]) => void) | null;
  children: ReactNode;
}

/** The dialogs over the details: a file dropped on one never opens the upload under it. */
export function Above({ onFiles, children }: AboveProps) {
  const take = (event: DragEvent<HTMLElement>) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.type === 'drop') onFiles?.([...event.dataTransfer.files]);
    else if (onFiles === null) event.dataTransfer.dropEffect = 'none';
  };
  return (
    <div className="contents" onDragOver={take} onDrop={take}>
      {children}
    </div>
  );
}

export function TooManyFiles({ count }: { count: number }) {
  return (
    <div role="alert" className="empty:hidden" data-testid="drop-too-many">
      {count > 0 ? (
        <Note title="Only one file can replace a picture." warning>
          You dropped {count}, and nothing was changed. Drop one file here. To add them as new pictures, close these
          details and drop them on the list.
        </Note>
      ) : null}
    </div>
  );
}

const ZONE = cn(
  'bg-card pointer-events-none absolute inset-2 z-10 grid place-content-center justify-items-center gap-3',
  'rounded-lg border-2 border-dashed p-6 text-center',
);

/** Lies over the details while a file is dragged over the window. */
export function DropZone({ title, version }: { title: string; version: number }) {
  const files = useDraggedFiles();
  if (files === 0) return null;
  const isMany = files > 1;
  return (
    <div className={cn(ZONE, isMany ? 'border-warning' : 'border-primary')} data-testid="drop-zone">
      <ICON.media className={cn('size-8', isMany ? 'text-warning' : 'text-primary')} aria-hidden="true" />
      <p className="text-lg font-semibold wrap-anywhere">
        {isMany ? 'Only one file can replace a picture' : `Drop here to replace ${title}`}
      </p>
      <p className="text-muted-foreground max-w-xs text-sm">
        {isMany
          ? `You are dragging ${files} files.`
          : `You see both pictures before version ${version} is saved.`}
      </p>
    </div>
  );
}
