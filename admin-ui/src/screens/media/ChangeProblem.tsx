// Why a change is not saved, or not known to be, with what a person can do about it; and the buttons of a dialog that
// makes a change, which say when it can still be stopped.
import { useEffect, useRef, type ReactNode } from 'react';

import type { Changing } from './use-change';

import { Note } from '@/components/note';
import { Button } from '@/components/ui/button';
import { textButtonClass } from '@/lib/classes';

const BUSY =
  'Another piece of work (a publish, a sync or another change) holds this site. Nothing was changed; try again in a ' +
  'moment.';

interface ChangeProblemProps {
  changing: Changing;
  /** The form still says what the refused change did; else "Try again" would save the words of before. */
  isAsSent?: boolean;
  children?: ReactNode;
}

export function ChangeProblem({ changing, isAsSent = true, children }: ChangeProblemProps) {
  const { state, again } = changing;
  const ref = useRef<HTMLDivElement>(null);
  // It can come below the visible part of a drawer.
  useEffect(() => {
    // Newer browsers answer a promise, which is no clean-up of an effect.
    void ref.current?.scrollIntoView({ block: 'nearest' });
  }, [state]);
  if (state.kind !== 'refused' && state.kind !== 'unknown') return null;
  const isUnknown = state.kind === 'unknown';
  const text = !isUnknown && state.code === 'STATE_LOCKED' ? BUSY : state.message;
  return (
    <div ref={ref} role="alert" data-testid="change-problem">
      <Note title={isUnknown ? 'It is not known yet whether this was saved.' : 'Not saved.'} warning>
        {text} {isUnknown ? 'Sending it again saves it once at most. ' : null}
        {children}
        {isUnknown || (state.retry && isAsSent) ? (
          <button type="button" className={textButtonClass} onClick={again}>
            {isUnknown ? 'Send it again' : 'Try again'}
          </button>
        ) : null}
      </Note>
    </div>
  );
}

interface ChangeButtonsProps {
  changing: Changing;
  label: string;
  /** The label while the change is on its way. */
  busy: string;
  disabled: boolean;
  /** The form the button submits; else `onSubmit` runs. */
  form?: string;
  onSubmit?: () => void;
  onClose: () => void;
}

/** Cancel stops a change whose bytes are still on their way; one that was sent can no longer be stopped. */
export function ChangeButtons({ changing, label, busy, disabled, form, onSubmit, onClose }: ChangeButtonsProps) {
  const isSent = changing.state.kind === 'sending';
  const cancel = () => (changing.stop() ? onClose() : changing.leave(onClose));
  return (
    <>
      {isSent ? (
        <span role="status" className="text-muted-foreground mr-auto self-center text-xs">
          Sent: it can no longer be stopped.
        </span>
      ) : null}
      <Button type="button" variant="outline" disabled={isSent} onClick={cancel}>
        {changing.state.kind === 'unknown' ? 'Close' : 'Cancel'}
      </Button>
      <Button
        {...(form ? { type: 'submit', form } : { type: 'button', onClick: onSubmit })}
        disabled={disabled || changing.isOpen}
      >
        {changing.isRunning ? busy : label}
      </Button>
    </>
  );
}

/** What Escape and the close button of such a dialog do. */
export const closeChange = (changing: Changing, onClose: () => void) => () =>
  changing.stop() ? onClose() : changing.leave(onClose);
