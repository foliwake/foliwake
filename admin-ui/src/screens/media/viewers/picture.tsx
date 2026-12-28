// A picture: a small copy of it, which opens the picture viewer (../viewer/).
import { Maximize2 } from 'lucide-react';

import { SmallPicture } from '../Thumb';
import type { FileViewer, ViewerProps } from './viewer';

import { cn } from '@/lib/utils';

const LOOK_BUTTON =
  'focus-visible:ring-ring/50 block shrink-0 cursor-zoom-in rounded-md outline-none focus-visible:ring-[3px]';

function LargePicture({ spoken, source, onLook }: ViewerProps) {
  return (
    <button
      type="button"
      className={cn(LOOK_BUTTON, 'relative rounded-lg')}
      aria-label={`Look closely: ${spoken}`}
      data-testid="media-look"
      onClick={onLook}
    >
      <SmallPicture load={source.thumbnail} profile="detail" alt="" className="h-64 w-full rounded-lg" />
      <span className="bg-card absolute right-2 bottom-2 flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs">
        <Maximize2 className="size-3.5" aria-hidden="true" />
        Look closely
      </span>
    </button>
  );
}

function VersionPicture({ version, source, onLook }: ViewerProps) {
  return (
    <button type="button" className={LOOK_BUTTON} aria-label={`Look closely at version ${version.n}`} onClick={onLook}>
      <SmallPicture load={source.thumbnail} alt="" className="h-11 w-16 rounded-md" />
    </button>
  );
}

export const picture: FileViewer = {
  Details: LargePicture,
  Version: VersionPicture,
  versionPlace: 'before',
  note: 'private original',
};
