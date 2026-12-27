// The folders of Media. A folder is part of a picture's path, so it is there while a picture is in it.
import { ChevronRight, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';

import type { MediaFolder } from '../../api/media-types';
import type { Asked } from './use-answer';
import type { Folders } from './use-folders';

import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const ROW = cn(
  'flex min-h-8 w-full items-center rounded-md pointer-coarse:min-h-11',
  'has-[[aria-current=true]]:bg-accent has-[[aria-current=true]]:text-primary',
  'not-has-[[aria-current=true]]:hover:bg-muted',
);
const NAME = cn(
  'flex min-w-0 flex-1 cursor-pointer items-center gap-2 self-stretch rounded-md pr-2 text-left outline-none',
  'aria-[current=true]:font-semibold focus-visible:ring-ring/50 focus-visible:ring-[3px]',
);
const OPENER = cn(
  'text-muted-foreground grid size-7 shrink-0 cursor-pointer place-items-center rounded-md outline-none',
  'pointer-coarse:size-11 focus-visible:ring-ring/50 focus-visible:ring-[3px]',
);

interface TreeProps {
  folders: Folders;
  /** The folder shown, '' for all of them; null: none, but the trash. */
  current: string | null;
  onPick: (folder: string) => void;
}

interface TrashProps {
  /** How many pictures are there. */
  inTrash: Asked<number>;
  onTrash: () => void;
}

function Name({
  label,
  count,
  isCurrent,
  onPick,
  icon,
}: {
  label: string;
  /** Null: not known, so nothing is said of it. */
  count: number | null;
  isCurrent: boolean;
  onPick: () => void;
  icon?: ReactNode;
}) {
  return (
    <button type="button" className={NAME} aria-current={isCurrent} onClick={onPick}>
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count === null ? null : (
        <span className="text-muted-foreground text-xs font-normal tabular-nums">
          {count}
          <span className="sr-only"> pictures</span>
        </span>
      )}
    </button>
  );
}

function FolderRow({ folder, ...tree }: TreeProps & { folder: MediaFolder }) {
  const isOpen = tree.folders.open.has(folder.path);
  return (
    <li>
      <div className={ROW}>
        {folder.folders > 0 ? (
          <button
            type="button"
            className={OPENER}
            aria-expanded={isOpen}
            aria-label={`Folders in ${folder.path}`}
            onClick={() => tree.folders.toggle(folder.path)}
          >
            <ChevronRight className={cn('size-4', isOpen && 'rotate-90')} aria-hidden="true" />
          </button>
        ) : (
          <span className="w-7 shrink-0 pointer-coarse:w-11" />
        )}
        <Name
          label={folder.name}
          count={folder.items}
          isCurrent={tree.current === folder.path}
          onPick={() => tree.onPick(folder.path)}
        />
      </div>
      {isOpen ? <Level at={folder.path} {...tree} /> : null}
    </li>
  );
}

function Level({ at, ...tree }: TreeProps & { at: string }) {
  const level = tree.folders.levels[at];
  if (!level || level.folders.length === 0) return null;
  return (
    <ul className={cn('grid', at !== '' && 'ml-3 border-l pl-1')}>
      {level.folders.map((folder) => (
        <FolderRow key={folder.path} folder={folder} {...tree} />
      ))}
    </ul>
  );
}

/** Always there, whatever is known of what is in it: it is the only way back for a picture. */
function Trash({ inTrash, isCurrent, onTrash }: TrashProps & { isCurrent: boolean }) {
  const icon = <Trash2 className="size-4" aria-hidden="true" />;
  return (
    <div className="mt-2 grid gap-1 border-t pt-2" data-testid="media-trash">
      <div className={cn(ROW, 'pl-2')}>
        <Name label="Trash" count={inTrash.answer} isCurrent={isCurrent} onPick={onTrash} icon={icon} />
      </div>
      {inTrash.failure ? (
        <p className="text-muted-foreground px-2 text-xs" role="status">
          Its pictures could not be counted.{' '}
          <button type="button" className={textButtonClass} onClick={inTrash.ask}>
            Try again
          </button>
        </p>
      ) : null}
    </div>
  );
}

export function FolderTree({ inTrash, onTrash, ...tree }: TreeProps & TrashProps) {
  const top = tree.folders.levels[''];
  const total = top ? top.items + top.folders.reduce((sum, { items }) => sum + items, 0) : null;
  return (
    <nav aria-label="Folders" className="grid content-start gap-0.5 text-sm" data-testid="media-folders">
      <div className={cn(ROW, 'pl-2')}>
        {total === null ? null : (
          <Name label="All pictures" count={total} isCurrent={tree.current === ''} onPick={() => tree.onPick('')} />
        )}
      </div>
      <Level at="" {...tree} />
      {tree.folders.isFailed ? (
        <p className="text-muted-foreground px-2 text-xs" role="status">
          The folders could not be read.{' '}
          <button type="button" className={textButtonClass} onClick={tree.folders.retry}>
            Try again
          </button>
        </p>
      ) : null}
      <Trash inTrash={inTrash} isCurrent={tree.current === null} onTrash={onTrash} />
    </nav>
  );
}
