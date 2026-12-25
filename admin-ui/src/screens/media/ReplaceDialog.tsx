// A new version of a picture from a file: told apart from the current one before it is sent, sent once, and named as
// the next version.
import { useRef, useState } from 'react';

import type { AdminApi } from '../../api/client';
import { sendOriginal } from '../../api/media-files';
import type { StoredFile } from '../../api/media-types';
import { formatBytes } from '../storage/summary-texts';
import { ChangeProblem } from './ChangeProblem';
import type { ItemDialogProps } from './MoveDialog';
import { LocalPicture, Thumb } from './Thumb';
import { currentOf, factsOf, nextNumber } from './Versions';
import { HASH_NEEDS_HTTPS, canHash, storedFileOf } from './hash-file';
import { notSent } from './run-change';
import { EXTENSIONS, unusableFile } from './upload-rows';
import { useChange } from './use-change';

import { Modal } from '@/components/modal';
import { Note } from '@/components/note';
import { Button } from '@/components/ui/button';

interface Chosen {
  file: File;
  stored: StoredFile | null;
  problem: string | null;
}

export const ACCEPT = EXTENSIONS.map((extension) => `.${extension}`).join(',');

function useChosenFile() {
  const [chosen, setChosen] = useState<Chosen | null>(null);
  async function choose(file: File) {
    const problem = canHash() ? unusableFile(file) : HASH_NEEDS_HTTPS;
    setChosen({ file, stored: null, problem });
    if (problem !== null) return;
    const read = await storedFileOf(file).then(
      (stored) => ({ stored, problem: null }),
      () => ({ stored: null, problem: 'The file could not be read.' }),
    );
    // Another file may have been chosen while this one was read.
    setChosen((now) => (now?.file === file ? { file, ...read } : now));
  }
  return { chosen, choose };
}

function Side({ title, facts, children }: { title: string; facts: string; children: React.ReactNode }) {
  return (
    <div className="grid content-start gap-1.5">
      <span className="text-muted-foreground text-xs font-semibold">{title}</span>
      {children}
      <span className="text-muted-foreground text-xs">{facts}</span>
    </div>
  );
}

export function ReplaceDialog({ api, core, site, item, onSaved, onClose }: ItemDialogProps & { api: AdminApi }) {
  const { chosen, choose } = useChosenFile();
  const input = useRef<HTMLInputElement>(null);
  const current = currentOf(item);
  const next = nextNumber(item);
  const changing = useChange(core, site, (saved) => {
    onSaved(saved);
    onClose();
  });
  const { stored = null, file, problem = null } = chosen ?? {};
  const isSame = stored?.sha256 === current.sha256;
  const canSend = stored !== null && !isSame && !changing.isRunning;
  const replace = () =>
    changing.run(item, async (change) => {
      await sendOriginal(api, site, stored!, file!).catch(notSent);
      return core.addMediaVersion(change, stored!);
    });
  const pick = (
    <Button type="button" variant="outline" disabled={changing.isRunning} onClick={() => input.current?.click()}>
      {chosen ? 'Choose another file' : 'Choose a file'}
    </Button>
  );
  return (
    <Modal
      title="Replace picture"
      onClose={onClose}
      testId="media-replace"
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={!canSend} onClick={() => void replace()}>
            {changing.isRunning ? 'Sending…' : `Replace with version ${next}`}
          </Button>
        </>
      }
    >
      <input
        ref={input}
        type="file"
        accept={ACCEPT}
        className="sr-only"
        aria-label="New picture"
        tabIndex={-1}
        onChange={(event) => {
          const [picked] = event.target.files ?? [];
          if (picked) void choose(picked);
          changing.clear();
          event.target.value = '';
        }}
      />
      <div className="grid grid-cols-2 gap-4">
        <Side title={`Current · version ${current.n}`} facts={factsOf(current)}>
          <Thumb
            of={{ site, item: item.id, version: current.n }}
            alt="The current picture"
            className="h-40 rounded-md"
          />
        </Side>
        <Side title={`New · version ${next}`} facts={file ? `${file.name} · ${formatBytes(file.size)}` : ''}>
          {file ? (
            <LocalPicture file={file} alt="The new picture" className="h-40 rounded-md" />
          ) : (
            <span className="grid h-40 place-items-center rounded-md border border-dashed">{pick}</span>
          )}
        </Side>
      </div>
      {file ? <div>{pick}</div> : null}
      <div role="status" className="grid gap-3">
        {file && stored === null && problem === null ? <p>Reading the file…</p> : null}
        {isSame ? <Note title="This is the current picture.">There is nothing to replace.</Note> : null}
        {problem ? (
          <Note title="This file cannot be used." warning>
            {problem}
          </Note>
        ) : null}
      </div>
      <p className="text-muted-foreground">
        The path, title, alt text and tags stay. Version {current.n} is kept, and you can restore it at any time.
      </p>
      <ChangeProblem changing={changing} />
    </Modal>
  );
}
