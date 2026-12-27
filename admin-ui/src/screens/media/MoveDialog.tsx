// Another path for a picture: a new name, another folder, or both. The old path keeps naming it.
import { useState, type FormEvent } from 'react';

import type { CoreClient } from '../../api/core';
import type { MediaItem } from '../../api/media-types';
import { useHold } from '../../shell/leave-guard';
import { ChangeButtons, ChangeProblem, closeChange } from './ChangeProblem';
import { pathProblem } from './path-name';
import { useChange } from './use-change';

import { TextField } from '@/components/fields';
import { Modal } from '@/components/modal';
import { codeClass } from '@/lib/classes';

export interface ItemDialogProps {
  core: CoreClient;
  site: string;
  item: MediaItem;
  onSaved: (item: MediaItem | null) => void;
  onClose: () => void;
}

/** Refusals that are about the path itself, said at its field. */
const PATH_REFUSALS: Readonly<Record<string, string>> = {
  CATALOG_NAME_TAKEN: 'Another picture has this path. Choose another one.',
  MEDIA_NAME_TRASHED: 'A picture in the trash keeps this path. Restore that one, or choose another path.',
  CATALOG_NAME_IS_ALIAS: 'This is a former path of a picture, which it still names. Choose another one.',
};

export function MoveDialog({ core, site, item, onSaved, onClose }: ItemDialogProps) {
  const [path, setPath] = useState(item.path);
  const changing = useChange(core, site, (saved) => {
    onSaved(saved);
    onClose();
  });
  const { state } = changing;
  const taken = state.kind === 'refused' ? PATH_REFUSALS[state.code] : undefined;
  const isSame = path === item.path;
  const error = pathProblem(path) ?? taken;
  const typed = useHold(isSame || changing.isSent ? null : 'The new path you typed is not saved.');
  const close = closeChange(changing, () => typed.leave(onClose));
  function submit(event: FormEvent) {
    event.preventDefault();
    if (isSame || error) return;
    changing.start('move', { item: `~${item.id}`, rev: item.rev, to: path });
  }
  return (
    <Modal
      title="Rename or move"
      onClose={close}
      initialFocus="input"
      testId="media-move"
      footer={
        <ChangeButtons
          changing={changing}
          form="media-move-form"
          label="Move"
          busy="Moving…"
          disabled={isSame || Boolean(error)}
          onClose={() => typed.leave(onClose)}
        />
      }
    >
      <p>
        Now at <code className={codeClass}>{item.path}</code>
      </p>
      <form id="media-move-form" onSubmit={submit} noValidate>
        <TextField
          label="New path"
          name="path"
          value={path}
          mono
          error={error}
          readOnly={changing.isOpen}
          help="Folders are part of the path: ge/signs/yield. A new folder is there with its first picture."
          onChange={(next) => {
            setPath(next.trim());
            changing.clear();
          }}
        />
      </form>
      <p className="text-muted-foreground text-xs">
        The old path keeps naming this picture. Its versions, alt text and tags go with it.
      </p>
      {taken ? null : <ChangeProblem changing={changing} />}
    </Modal>
  );
}
