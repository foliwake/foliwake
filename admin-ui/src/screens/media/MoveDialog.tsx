// Another path for a picture: a new name, another folder, or both. The old path keeps naming it.
import { useState, type FormEvent } from 'react';

import type { CoreClient } from '../../api/core';
import type { MediaItem } from '../../api/media-types';
import { ChangeProblem } from './ChangeProblem';
import { pathProblem } from './path-name';
import { useChange } from './use-change';

import { TextField } from '@/components/fields';
import { Modal } from '@/components/modal';
import { Button } from '@/components/ui/button';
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
  CATALOG_NAME_IS_ALIAS: 'This is a former path of a picture, which it still names. Choose another one.',
};

export function MoveDialog({ core, site, item, onSaved, onClose }: ItemDialogProps) {
  const [path, setPath] = useState(item.path);
  const changing = useChange(core, site, (saved) => {
    onSaved(saved);
    onClose();
  });
  const { problem, isRunning } = changing;
  const taken = problem?.kind === 'refused' ? PATH_REFUSALS[problem.code] : undefined;
  const isSame = path === item.path;
  const error = pathProblem(path) ?? taken;
  function submit(event: FormEvent) {
    event.preventDefault();
    if (isSame || error) return;
    void changing.run(item, (change) => core.moveMedia(change, path));
  }
  return (
    <Modal
      title="Rename or move"
      onClose={onClose}
      initialFocus="input"
      testId="media-move"
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="media-move-form" disabled={isSame || Boolean(error) || isRunning}>
            {isRunning ? 'Moving…' : 'Move'}
          </Button>
        </>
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
