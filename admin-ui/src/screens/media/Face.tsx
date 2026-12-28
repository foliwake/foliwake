// The current file of an item at the top of its details: what its viewer shows, and what kind of file it is.
import type { MediaItem } from '../../api/media-types';
import { currentOf, factsOf } from './Versions';
import { Viewed } from './viewers/Viewed';
import { viewerOf } from './viewers/registry';

interface FaceProps {
  site: string;
  item: MediaItem;
  /** Opens the picture viewer with a version. */
  onLook: (n: number) => void;
}

export function Face({ site, item, onLook }: FaceProps) {
  const current = currentOf(item);
  const { note } = viewerOf(item.kind, current);
  return (
    <div className="grid gap-2">
      <Viewed site={site} item={item} version={current} as="Details" onLook={onLook} />
      <p className="text-muted-foreground text-xs">
        {factsOf(current)}
        {note === null ? null : ` · ${note}`}
      </p>
    </div>
  );
}
