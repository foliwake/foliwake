// The dialog of taking a source out of a site for good. One dialog from the plan to the end: what it shows and which
// actions it has is the state of the run (removal-run.ts); nothing is decided here.
import { useEffect, useId, useRef, useState } from 'react';

import type { RemovePlan } from '../../../api/source-removal-types';
import { RemovalBody, type TypedId } from './RemovalBody';
import { isRepair } from './plan-steps';
import { type RemovalState, planOf } from './removal-run';
import { statusText, titleOf } from './removal-texts';
import type { OpenRemoval } from './site-removals';

import { Modal } from '@/components/modal';
import { Button } from '@/components/ui/button';

/** What was typed counts for the plan it was typed under, and for no other one. */
function useTypedId(plan: RemovePlan | null): TypedId {
  const formId = useId();
  const [typed, setTyped] = useState<{ plan: RemovePlan | null; text: string }>({ plan: null, text: '' });
  const text = typed.plan === plan ? typed.text : '';
  return {
    formId,
    text,
    setText: (next) => setTyped({ plan, text: next }),
    isRight: plan !== null && text.trim() === plan.source,
  };
}

/** The part that changes takes the focus with each new state: the button that was pressed is gone by then. */
function useFocusOnChange(state: RemovalState) {
  const ref = useRef<HTMLDivElement>(null);
  const asked = state.at === 'asking' ? state.plan : null;
  useEffect(() => ref.current?.focus(), [state.at, asked]);
  return ref;
}

const isUnfinished = (state: RemovalState): boolean =>
  state.at === 'failed' || (state.at === 'ended' && (state.outcome === 'differs' || state.outcome === 'incomplete'));

function Action({ state, typed, onYes, onAgain }: ActionProps) {
  if (state.at === 'asking' && isRepair(state.plan)) {
    return (
      <Button type="button" onClick={onYes} data-testid="removal-repair-yes">
        Write back lost removals
      </Button>
    );
  }
  if (state.at === 'asking') {
    return (
      <Button
        type="submit"
        form={typed.formId}
        variant="destructive"
        disabled={!typed.isRight}
        data-testid="removal-yes"
      >
        {state.plan.retired === undefined ? 'Remove source' : 'Finish the removal'}
      </Button>
    );
  }
  if (!isUnfinished(state)) return null;
  return (
    <Button type="button" onClick={onAgain} data-testid="removal-look-again">
      Look at the plan
    </Button>
  );
}

interface ActionProps {
  state: RemovalState;
  typed: TypedId;
  onYes: () => void;
  onAgain: () => void;
}

function closeLabel({ at }: RemovalState): string {
  if (at === 'working') return 'Hide';
  return at === 'asking' || at === 'reading' ? 'Cancel' : 'Close';
}

export function RemovalDialog({
  removal,
  onAgain,
  onClose,
}: {
  removal: OpenRemoval;
  onAgain: () => void;
  onClose: () => void;
}) {
  const { run, name } = removal;
  const { view } = run;
  const { state } = view;
  const typed = useTypedId(planOf(state));
  const body = useFocusOnChange(state);
  const yes = () => run.confirm();
  return (
    <Modal
      title={titleOf(state, name)}
      onClose={onClose}
      testId="removal-dialog"
      initialFocus="[data-removal-body]"
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            {closeLabel(state)}
          </Button>
          <Action state={state} typed={typed} onYes={yes} onAgain={onAgain} />
        </>
      }
    >
      <p role="status" className="sr-only">
        {statusText(view)}
      </p>
      <div
        ref={body}
        tabIndex={-1}
        className="grid gap-3 outline-none"
        data-removal-body
        data-state={state.at}
        data-testid="removal-body"
      >
        <RemovalBody view={view} typed={typed} onYes={yes} />
      </div>
    </Modal>
  );
}
