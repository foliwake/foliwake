// The very file of the current version, chosen again: there is nothing to replace, but its bytes may be gone from the
// storage, and then no page that needs them can be published. Sending them stores them again where they were; when they
// are there, nothing is written. The catalog is not asked and does not change.
import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError } from '../../api/client';

import { Note } from '@/components/note';
import { textButtonClass } from '@/lib/classes';

/** `failed`: the server refused the file. `unknown`: no answer that says what became of it; it may be stored. */
type State =
  | { kind: 'ready' | 'sending' | 'back' | 'there' }
  | { kind: 'failed'; message: string }
  | { kind: 'unknown'; message: string };

const NO_ANSWER = 'No clear answer came from the server.';

const READY: State = { kind: 'ready' };

function endOf(isCreated: boolean | null): State {
  if (isCreated === null) return { kind: 'unknown', message: NO_ANSWER };
  return { kind: isCreated ? 'back' : 'there' };
}

/** Only a refusal says that nothing was stored: a lost answer, or a server that failed, may come after the write. */
function endOfError(error: unknown): State {
  const isRefusal = error instanceof ApiError && error.status >= 400 && error.status < 500;
  return isRefusal ? { kind: 'failed', message: error.message } : { kind: 'unknown', message: NO_ANSWER };
}

/** Sends the file; what was sent is stopped when the dialog closes, which leaves the storage as it was or repaired. */
function useSending(send: SendAgain) {
  const [state, setState] = useState<State>(READY);
  const running = useRef<AbortController | null>(null);
  /** A try before may have stored the file: a refusal of this one says nothing of that. */
  const isUncertain = useRef(false);
  useEffect(() => () => running.current?.abort(), []);
  const start = useCallback(async () => {
    const controller = new AbortController();
    running.current = controller;
    setState({ kind: 'sending' });
    const end = await send(controller.signal).then(endOf, endOfError);
    if (controller.signal.aborted) return;
    if (end.kind === 'unknown') isUncertain.current = true;
    setState(end.kind === 'failed' && isUncertain.current ? { ...end, kind: 'unknown' } : end);
  }, [send]);
  return { state, start };
}

/** Sends the file; whether it was stored now, or null when the server did not say it. */
export type SendAgain = (signal: AbortSignal) => Promise<boolean | null>;

interface BringBackProps {
  /** Another function is another file. */
  send: SendAgain;
  noun: 'picture' | 'file';
  /** How far a file is that goes in parts, from 0 to 1. */
  share?: number | null;
  /** The version whose file it is. */
  version: number;
  /** The storage has the file, now or since a try before: small pictures that failed can be read again. */
  onStored: () => void;
}

const HAS_IT = { picture: 'The storage has the file of this picture.', file: 'The storage has this file.' } as const;

const sendingText = (share: number | null): string =>
  share === null ? 'Sending the file…' : `Sending the file… ${Math.floor(share * 100)}%`;

export function BringBack({ send, noun, share = null, version, onStored }: BringBackProps) {
  const { state, start } = useSending(send);
  const isStored = state.kind === 'back' || state.kind === 'there';
  useEffect(() => {
    if (isStored) onStored();
  }, [isStored]); // eslint-disable-line react-hooks/exhaustive-deps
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
  if (state.kind === 'unknown') {
    return (
      <Note title="It is not known whether the file was stored." warning>
        {state.message} {button('Look again')}: the same file is sent once more, and the answer says whether the storage
        has it.
      </Note>
    );
  }
  if (state.kind === 'back') {
    return (
      <Note title="The file was brought back.">
        The storage had lost it and has it again, as version {version}. Nothing else changed.
      </Note>
    );
  }
  if (state.kind === 'there') {
    return <Note title={HAS_IT[noun]}>Nothing was changed.</Note>;
  }
  return (
    <Note title={`This is the current ${noun}.`}>
      {noun === 'picture' ? 'There is nothing to replace. ' : null}
      {state.kind === 'sending' ? (
        sendingText(share)
      ) : (
        <>
          If the storage lost {noun === 'picture' ? 'its file' : 'it'}, {button('store it again')}: the version stays
          the same.
        </>
      )}
    </Note>
  );
}
