// The buttons below the details of a picture, and the dialogs they and the versions open.
import type { MediaItem, SizedVersion } from '../../api/media-types';
import { isPicture } from './file-kind';

import { Button } from '@/components/ui/button';

export type ItemDialog =
  | { kind: 'move' | 'trash' | 'untrash' }
  | { kind: 'store-again' }
  | { kind: 'replace'; file: File | null }
  | { kind: 'restore'; version: SizedVersion };

interface ItemActionsProps {
  item: MediaItem;
  /** Words of it are on their way, or not known to be saved: they are settled before it can go to the trash. */
  isSettling: boolean;
  onReplace: () => void;
  onAsk: (dialog: ItemDialog) => void;
}

/** What can be done with the picture; one in the trash can only be restored. */
export function ItemActions({ item, isSettling, onReplace, onAsk }: ItemActionsProps) {
  if (item.state === 'trashed') {
    return (
      <Button type="button" onClick={() => onAsk({ kind: 'untrash' })}>
        Restore from the trash…
      </Button>
    );
  }
  return (
    <>
      {isPicture(item) ? (
        <Button type="button" onClick={onReplace}>
          Replace…
        </Button>
      ) : (
        <Button type="button" variant="outline" onClick={() => onAsk({ kind: 'store-again' })}>
          Store the file again…
        </Button>
      )}
      <Button type="button" variant="outline" onClick={() => onAsk({ kind: 'move' })}>
        Rename or move…
      </Button>
      <Button type="button" variant="outline" disabled={isSettling} onClick={() => onAsk({ kind: 'trash' })}>
        Move to trash…
      </Button>
    </>
  );
}
