// Into the trash and out of it. Nothing is removed: a picture there keeps its names and versions, and no page can newly
// show it. One that a page shows stays; the server decides that again when the change is made.
import { useEffect } from 'react';

import type { MediaItem } from '../../api/media-types';
import { ChangeButtons, ChangeProblem, closeChange } from './ChangeProblem';
import type { ItemDialogProps } from './MoveDialog';
import { Standing } from './Uses';
import { useChange } from './use-change';
import type { Using } from './use-uses';

import { Modal } from '@/components/modal';
import { Note } from '@/components/note';
import { codeClass } from '@/lib/classes';
import { when } from '@/lib/time';

const useStateChange = ({ core, site, item, onSaved, onClose }: ItemDialogProps, to: 'trash' | 'restore') => {
  const changing = useChange(core, site, (saved) => {
    onSaved(saved);
    onClose();
  });
  return { changing, send: () => changing.start(to, { item: `~${item.id}`, rev: item.rev }) };
};

export function TrashDialog({ using, ...dialog }: ItemDialogProps & { using: Using }) {
  const { site, item, onClose } = dialog;
  const { changing, send } = useStateChange(dialog, 'trash');
  const { uses, read } = using;
  const { state } = changing;
  // A request that did not go through may have met a page that is new: the pages are asked for again, and until they
  // are told nothing can be sent.
  const attempt = state.kind === 'refused' || state.kind === 'unknown' ? state : null;
  useEffect(() => {
    if (attempt !== null) read();
  }, [read, attempt]);
  const isFree = uses !== null && uses.total === 0;
  const isInUse = uses !== null && uses.total > 0;
  return (
    <Modal
      title="Move to the trash?"
      onClose={closeChange(changing, onClose)}
      testId="media-trash-dialog"
      footer={
        <ChangeButtons
          changing={changing}
          label="Move to trash"
          busy="Moving…"
          disabled={!isFree}
          onSubmit={send}
          onClose={onClose}
        />
      }
    >
      {isInUse ? null : (
        <p>
          <code className={codeClass}>{item.path}</code> leaves the lists, and no page can newly show it. Its versions
          and texts are kept, and so are its names: no other picture can have them. You can restore it at any time.
        </p>
      )}
      <Standing site={site} item={item} using={using} />
      <ChangeProblem changing={changing} />
    </Modal>
  );
}

export function RestoreItemDialog(dialog: ItemDialogProps) {
  const { item, onClose } = dialog;
  const { changing, send } = useStateChange(dialog, 'restore');
  return (
    <Modal
      title="Restore from the trash?"
      onClose={closeChange(changing, onClose)}
      testId="media-restore-item"
      footer={
        <ChangeButtons
          changing={changing}
          label="Restore"
          busy="Restoring…"
          disabled={false}
          onSubmit={send}
          onClose={onClose}
        />
      }
    >
      <p>
        <code className={codeClass}>{item.path}</code> is back in the lists with all its names, texts and versions, and
        pages can show it again.
      </p>
      <ChangeProblem changing={changing} />
    </Modal>
  );
}

/** Said at the top of the details of a picture in the trash. */
export function InTrash({ trashed }: { trashed: NonNullable<MediaItem['trashed']> }) {
  return (
    <div data-testid="media-in-trash">
      <Note title="In the trash.">
        Since {when(trashed.at)}. No page can newly show this picture. Restore it to change it or to use it again.
      </Note>
    </div>
  );
}
