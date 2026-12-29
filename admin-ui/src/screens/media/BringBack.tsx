// The very file of the current version, chosen again: there is nothing to replace, but its bytes may be gone from the
// storage, and then no page that needs them can be published. Sending them stores them again where they were; when they
// are there, nothing is written. The catalog is not asked and does not change.
import { useCallback, useEffect, useRef, useState } from 'react';

import type { AdminApi } from '../../api/client';
import { sendOriginal } from '../../api/media-files';
import type { StoredFile } from '../../api/media-types';

import { Note } from '@/components/note';
import { textButtonClass } from '@/lib/classes';

type State = { kind: 'ready' | 'sending' | 'back' | 'there' } | { kind: 'failed'; message: string };

const READY: State = { kind: 'ready' };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : 'The file could not be sent.');

/** Sends the file; what was sent is stopped when the dialog closes, which leaves the storage as it was or repaired. */
function useSending(send: (signal: AbortSignal) => Promise<boolean>) {
  const [state, setState] = useState<State>(READY);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const start = useCallback(async () => {
    const controller = new AbortController();
    running.current = controller;
    setState({ kind: 'sending' });
    const end = await send(controller.signal).then(
      (isCreated): State => ({ kind: isCreated ? 'back' : 'there' }),
      (error: unknown): State => ({ kind: 'failed', message: messageOf(error) }),
    );
    if (!controller.signal.aborted) setState(end);
  }, [send]);
  return { state, start };
}

interface BringBackProps {
  api: AdminApi;
  site: string;
  file: File;
  stored: StoredFile;
  /** The version whose file it is. */
  version: number;
  /** The storage has the file again: small pictures that failed can be read now. */
  onBack: () => void;
}

export function BringBack({ api, site, file, stored, version, onBack }: BringBackProps) {
  const send = useCallback(
    (signal: AbortSignal) => sendOriginal(api, site, stored, file, signal),
    [api, site, stored, file],
  );
  const { state, start } = useSending(send);
  const isBack = state.kind === 'back';
  useEffect(() => {
    if (isBack) onBack();
  }, [isBack]); // eslint-disable-line react-hooks/exhaustive-deps
  const button = (label: string) => (
    <button type="button" className={textButtonClass} onClick={() => void start()}>
      {label}
    </button>
  );
  if (state.kind === 'failed') {
    return (
      <Note title="The file was not stored." warning>
        {state.message} {button('Try again')}
      </Note>
    );
  }
  if (isBack) {
    return (
      <Note title="The file was brought back.">
        The storage had lost it and has it again, as version {version}. Nothing else changed.
      </Note>
    );
  }
  if (state.kind === 'there') {
    return <Note title="The storage has the file of this picture.">Nothing was changed.</Note>;
  }
  return (
    <Note title="This is the current picture.">
      There is nothing to replace.{' '}
      {state.kind === 'sending' ? (
        'Sending the file…'
      ) : (
        <>If the storage lost its file, {button('store it again')}: the version stays the same.</>
      )}
    </Note>
  );
}
