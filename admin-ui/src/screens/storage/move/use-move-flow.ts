// The state of the "Move storage…" drawer across its three steps: the draft and its connection check
// (Where to), core's plan for exactly that draft (What moves), and the owner's choices before the start
// (Confirm: pause publishing, the typed site ID). A step past Where to counts only while the check passed for
// the fields as they are; the plan is read again each time What moves opens, so it is never stale.
// Move back (`toOldCopy`) goes onto the site's kept old copy: there is no Where to and no check (the place is
// the one the last move left, and core checks it again at the start); the drawer opens at Confirm.
import { useCallback, useEffect, useMemo, useState } from 'react';

import type { CoreClient, CoreOperation } from '../../../api/core';
import type { MoveTarget } from '../../../api/storage-move-types';
import { draftKey, EMPTY_DRAFT, targetOf, type MoveDraft } from './move-draft';
import { typedMatches } from './plan-texts';
import { useMovePlan, useMoveStart } from './use-move-plan';
import { passedFor, useTargetCheck } from './use-target-check';

export type Stage = 'where' | 'what' | 'confirm';

export const STAGE_STEP: Record<Stage, number> = { where: 1, what: 2, confirm: 3 };

/** The target of a move back, and the key its plan is kept under. */
const OLD_COPY: MoveTarget = { kind: 'previous' };
const OLD_COPY_KEY = 'previous';

/** Move back reads its plan at once: it opens at Confirm, which shows the plan. */
function useOldCopyPlan(toOldCopy: boolean, readPlan: () => void) {
  useEffect(() => {
    if (toOldCopy) readPlan();
  }, [toOldCopy, readPlan]);
}

export function useMoveFlow(
  core: CoreClient,
  site: string,
  onStarted: (operation: CoreOperation) => void,
  toOldCopy = false,
) {
  const [draft, setDraft] = useState<MoveDraft>(EMPTY_DRAFT);
  const [tried, setTried] = useState(false);
  const [stage, setStage] = useState<Stage>(toOldCopy ? 'confirm' : 'where');
  const [pausePublishing, setPausePublishing] = useState(false);
  const [typed, setTyped] = useState('');
  const { check, run: runCheck } = useTargetCheck(core, site);
  const { plan, load } = useMovePlan(core, site);
  const { start, run: runStart } = useMoveStart(core, site, onStarted);
  const key = useMemo(() => (toOldCopy ? OLD_COPY_KEY : draftKey(draft)), [toOldCopy, draft]);
  const target = useMemo(() => (toOldCopy ? OLD_COPY : targetOf(draft)), [toOldCopy, draft]);
  const pass = toOldCopy || passedFor(check, key);
  const ready = plan.state === 'ready' && plan.key === key ? plan.plan : null;

  const readPlan = useCallback(() => {
    if (target) void load(target, key);
  }, [target, key, load]);
  useOldCopyPlan(toOldCopy, readPlan);

  const toWhat = () => {
    setStage('what');
    readPlan();
  };
  const toConfirm = () => setStage('confirm');
  const back = () => (stage === 'confirm' ? toWhat() : setStage('where'));
  const begin = () => {
    if (target && ready && typedMatches(typed, ready.confirm))
      void runStart({ target, plan: ready, typed, pausePublishing });
  };

  return {
    toOldCopy,
    draft,
    setDraft,
    tried,
    setTried,
    key,
    check,
    runCheck,
    pass,
    stage: pass ? stage : 'where',
    plan,
    ready,
    pausePublishing,
    setPausePublishing,
    typed,
    setTyped,
    start,
    readPlan,
    toWhat,
    toConfirm,
    back,
    begin,
  };
}

export type MoveFlow = ReturnType<typeof useMoveFlow>;

/** Why What moves cannot go on to Confirm yet; null when it can. */
export function whatWhyNot(flow: MoveFlow): string | null {
  if (flow.ready) return flow.ready.problem ? 'This move can’t start now.' : null;
  return flow.plan.state === 'failed' ? 'Read what moves first.' : 'Counting what moves…';
}

/** Why the move cannot start yet; null when it can. */
export function confirmWhyNot(flow: MoveFlow): string | null {
  if (!flow.ready || flow.ready.problem) return 'This move can’t start now.';
  return typedMatches(flow.typed, flow.ready.confirm) ? null : 'Type the site ID first.';
}
