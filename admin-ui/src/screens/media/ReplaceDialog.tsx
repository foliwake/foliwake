// A new version of a picture from a file: told apart from the current one before it is sent, sent once, and named as
// the next version.
import { useCallback, useEffect, useRef, useState } from 'react';

import type { AdminApi } from '../../api/client';
import { sendOriginal } from '../../api/media-files';
import type { StoredFile } from '../../api/media-types';
import { formatBytes } from '../storage/summary-texts';
import { useHold } from '../../shell/leave-guard';
import { BringBack, type SendAgain } from './BringBack';
import { ChangeButtons, ChangeProblem, closeChange } from './ChangeProblem';
import type { ItemDialogProps } from './MoveDialog';
import { LocalPicture, Thumb } from './Thumb';
import { Reach } from './Uses';
import { currentOf, factsOf, nextNumber } from './Versions';
import { TooManyFiles, useOneFile } from './drop-replace';
import { HASH_NEEDS_HTTPS, canHash, storedFileOf } from './hash-file';
import { EXTENSIONS, unusableFile } from './upload-rows';
import { useChange } from './use-change';
import type { Using } from './use-uses';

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

interface ReplaceDialogProps extends ItemDialogProps {
  api: AdminApi;
  using: Using;
  /** The file that was dropped on the details and opened this dialog; null for none. */
  dropped: File | null;
  /** The storage has the file of the current version, which it may have lost before. */
  onStored: () => void;
}

export function ReplaceDialog(props: ReplaceDialogProps) {
  const { api, core, site, item, using, dropped, onStored, onSaved, onClose } = props;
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
  const sendAgain = useCallback<SendAgain>(
    async (signal) => (stored && file ? sendOriginal(api, site, stored, file, signal) : null),
    [api, site, stored, file],
  );
  // Once it is sent, the hold of the change says so instead.
  const isUnsent = stored !== null && !isSame && !changing.isSent;
  const chosenHold = useHold(isUnsent ? 'The new picture you chose is not sent.' : null, changing.stop);
  const close = closeChange(changing, () => chosenHold.leave(onClose));
  const replace = () => {
    if (!stored || !file) return;
    const payload = { item: `~${item.id}`, rev: item.rev, file: stored };
    changing.start('addVersion', payload, (signal) => sendOriginal(api, site, stored, file, signal));
  };
  const take = (picked: File) => {
    void choose(picked);
    changing.clear();
  };
  const [thumb, setThumb] = useState(0);
  const readAgain = () => {
    setThumb((n) => n + 1);
    onStored();
  };
  const { target, tooMany } = useOneFile(take);
  useEffect(() => {
    if (dropped) take(dropped);
    // Once: what is dropped later is dropped on this dialog.
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const pick = (
    <Button type="button" variant="outline" disabled={changing.isOpen} onClick={() => input.current?.click()}>
      {chosen ? 'Choose another file' : 'Choose a file'}
    </Button>
  );
  return (
    <Modal
      title="Replace picture"
      onClose={close}
      testId="media-replace"
      drop={changing.isOpen ? undefined : target}
      footer={
        <ChangeButtons
          changing={changing}
          label={`Replace with version ${next}`}
          busy="Sending…"
          disabled={stored === null || isSame}
          onSubmit={replace}
          onClose={() => chosenHold.leave(onClose)}
        />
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
          if (picked) take(picked);
          event.target.value = '';
        }}
      />
      <TooManyFiles count={tooMany} />
      <div className="grid grid-cols-2 gap-4">
        <Side title={`In the catalog · version ${current.n}`} facts={factsOf(current)}>
          <Thumb
            key={thumb}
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
        {isSame && stored && file ? (
          <BringBack
            key={`${file.name}:${file.lastModified}`}
            send={sendAgain}
            noun="picture"
            version={current.n}
            onStored={readAgain}
          />
        ) : null}
        {problem ? (
          <Note title="This file cannot be used." warning>
            {problem}
          </Note>
        ) : null}
      </div>
      <Reach using={using} />
      <p className="text-muted-foreground">
        The path, title, alt text and tags stay. Version {current.n} is kept, and you can restore it at any time.
      </p>
      <ChangeProblem changing={changing} />
    </Modal>
  );
}
