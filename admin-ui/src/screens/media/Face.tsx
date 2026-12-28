// How the current file of an item looks, or sounds: a picture that opens the viewer, a player, or a mark with the type.
import { Maximize2 } from 'lucide-react';

import type { PictureOf } from '../../api/media-files';
import type { MediaItem } from '../../api/media-types';
import { Player } from './Player';
import { FileMark, Thumb } from './Thumb';
import { LOOK_BUTTON, currentOf, factsOf } from './Versions';
import { spokenAlt } from './alt-rows';
import { isPicture, isRecording } from './file-kind';

import { cn } from '@/lib/utils';

interface FaceProps {
  /** The current version. */
  picture: PictureOf;
  item: MediaItem;
  onLook: () => void;
}

/** The current picture, which opens the viewer. */
function LargePicture({ picture, item, onLook }: FaceProps) {
  return (
    <button
      type="button"
      className={cn(LOOK_BUTTON, 'relative rounded-lg')}
      aria-label={`Look closely: ${spokenAlt(item.alt, item.title)}`}
      data-testid="media-look"
      onClick={onLook}
    >
      <Thumb of={picture} profile="detail" alt="" className="h-64 w-full rounded-lg" />
      <span className="bg-card absolute right-2 bottom-2 flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs">
        <Maximize2 className="size-3.5" aria-hidden="true" />
        Look closely
      </span>
    </button>
  );
}

function Shown(props: FaceProps) {
  const { picture, item } = props;
  if (isPicture(item)) return <LargePicture {...props} />;
  if (isRecording(item)) return <Player key={`${item.id} ${item.current}`} of={picture} title={item.title} />;
  return <FileMark version={currentOf(item)} className="h-24 w-full rounded-lg" />;
}

/** How the item looks, and what its current file is. */
export function Face(props: FaceProps) {
  const { item } = props;
  return (
    <div className="grid gap-2">
      <Shown {...props} />
      <p className="text-muted-foreground text-xs">
        {factsOf(currentOf(item))}
        {isPicture(item) ? ' · private original' : null}
      </p>
    </div>
  );
}
