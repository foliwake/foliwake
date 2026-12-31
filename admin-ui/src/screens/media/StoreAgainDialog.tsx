// The file of the current version of an item that is no picture, chosen again because the storage lost it. Only the
// very same bytes can take its place; they are compared before anything is sent. The catalog is not asked and does
// not change.
import { useCallback, useEffect, useRef, useState } from 'react';

import { sendFile } from '../../api/catalog-upload';
import { type AdminApi, ApiError } from '../../api/client';
import type { MediaItem, MediaVersion } from '../../api/media-types';
import { formatBytes } from '../storage/summary-texts';
import { BringBack, type SendAgain } from './BringBack';
import { currentOf, factsOf } from './Versions';
import { refusalWords } from './file-form';
import { HASH_NEEDS_HTTPS, canHash, hashOf } from './hash-file';
import { wholePercent } from './use-reading';

import { Modal } from '@/components/modal';
import { Note } from '@/components/note';
import { Button } from '@/components/ui/button';

type Compared =
  | { is: 'none' }
  | { is: 'reading'; file: File; share: number }
  | { is: 'same'; file: File }
  | { is: 'other' | 'unread'; file: File; why: string };

/** Why the file is another one, as far as its size says. */
function otherSize({ size }: File, { bytes, n }: MediaVersion): string | null {
  if (size === bytes) return null;
  const isRoundedAlike = formatBytes(size) === formatBytes(bytes);
  const shown = isRoundedAlike ? (count: number) => `${count.toLocaleString('en')} bytes` : formatBytes;
  return `It has ${shown(size)}, and version ${n} has ${shown(bytes)}.`;
}

/** Compares a chosen file with that of the version; another choice, or the end of the dialog, stops it. */
function useCompared(version: MediaVersion) {
  const [compared, setCompared] = useState<Compared>({ is: 'none' });
  const reading = useRef<AbortController | null>(null);
  useEffect(() => () => reading.current?.abort(), []);

  async function compare(file: File) {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    const { signal } = controller;
    const why = otherSize(file, version);
    if (why !== null) return setCompared({ is: 'other', file, why });
    const tell = (share: number) => setCompared({ is: 'reading', file, share: wholePercent(share) });
    tell(0);
    try {
      const sha256 = await hashOf(file, { signal, onShare: tell });
      if (signal.aborted) return;
      const isSame = sha256 === version.sha256;
      setCompared(
        isSame ? { is: 'same', file } : { is: 'other', file, why: 'Its size is the same, its content is not.' },
      );
    } catch {
      if (!signal.aborted) setCompared({ is: 'unread', file, why: 'The file could not be read.' });
    }
  }
  return { compared, compare };
}

/** A refusal of the file as one of its format, without what a program could do instead. */
function inPlainWords(error: unknown): never {
  if (!(error instanceof ApiError)) throw error;
  throw new ApiError(error.status, { code: error.code, message: refusalWords(error.message).text });
}

function Said({ compared }: { compared: Compared }) {
  if (compared.is === 'reading') return <p>Reading the file… {Math.floor(compared.share * 100)}%</p>;
  if (compared.is === 'unread') return <Note title={compared.why} warning />;
  if (compared.is !== 'other') return null;
  return (
    <Note title="This is another file." warning>
      {compared.why} Only the very same file can be stored again. To add another one as a new version, use the command
      line.
    </Note>
  );
}

interface StoreAgainDialogProps {
  api: AdminApi;
  site: string;
  item: MediaItem;
  /** The storage has the file, now or since before. */
  onStored: () => void;
  onClose: () => void;
}

export function StoreAgainDialog({ api, site, item, onStored, onClose }: StoreAgainDialogProps) {
  const current = currentOf(item);
  const { compared, compare } = useCompared(current);
  const [share, setShare] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const file = compared.is === 'same' ? compared.file : null;
  const { sha256, bytes, ext } = current;
  const send = useCallback<SendAgain>(
    async (signal) => {
      if (file === null) return null;
      const onShare = (sent: number) => setShare(wholePercent(sent));
      return sendFile(api, site, { sha256, bytes, ext }, file, { signal, onShare }).catch(inPlainWords);
    },
    [api, site, sha256, bytes, ext, file],
  );
  const take = (picked: File) => {
    setShare(null);
    void compare(picked);
  };
  return (
    <Modal title="Store the file again" onClose={onClose} testId="media-store-again">
      <p>
        If the storage lost the file of version {current.n} ({factsOf(current)}), choose the same file here. The item,
        its versions and its pages stay as they are.
      </p>
      <input
        ref={input}
        type="file"
        className="sr-only"
        aria-label="The same file"
        tabIndex={-1}
        onChange={(event) => {
          const [picked] = event.target.files ?? [];
          if (picked) take(picked);
          event.target.value = '';
        }}
      />
      {canHash() ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="outline" onClick={() => input.current?.click()}>
            {compared.is === 'none' ? 'Choose the file' : 'Choose another file'}
          </Button>
          {compared.is === 'none' ? null : <span className="wrap-anywhere">{compared.file.name}</span>}
        </div>
      ) : (
        <Note title="No uploads here." warning>
          {HASH_NEEDS_HTTPS}
        </Note>
      )}
      <div role="status" className="grid gap-3">
        <Said compared={compared} />
        {file ? (
          <BringBack
            key={`${file.name}:${file.lastModified}`}
            {...{ send, share, onStored }}
            noun="file"
            version={current.n}
          />
        ) : null}
      </div>
    </Modal>
  );
}
