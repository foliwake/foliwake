// "Move storage…": a drawer of three steps. Where to: the place, its fields and Check connection on one
// screen; Continue only after a check of exactly these fields passed. What moves: core's plan, in numbers.
// Confirm: the recap, the choice to pause publishing, and the site ID typed again; Move storage starts the
// move, the drawer closes and the run shows on the Storage tab. Move back (`toOldCopy`) opens at Confirm with
// the kept old copy as the place; Back shows What moves, and there Cancel closes (Where to is not offered).
import { useEffect, useRef, type ReactNode } from 'react';

import type { CoreClient, CoreOperation } from '../../../api/core';
import type { StorageKind, StorageSummary } from '../../../api/storage-types';
import { KIND_NAME } from '../storage-kind';
import { missingVariable } from './check-texts';
import { Confirm } from './Confirm';
import { draftProblems, fieldsFromCore, targetOf, type DraftField, type MoveDraft } from './move-draft';
import { StepFooter } from './StepFooter';
import { Stepper } from './Stepper';
import { TargetCheck } from './TargetCheck';
import { TargetFields } from './TargetFields';
import { confirmWhyNot, STAGE_STEP, useMoveFlow, whatWhyNot, type MoveFlow, type Stage } from './use-move-flow';
import type { TargetCheck as Check } from './use-target-check';
import { WhatMoves } from './WhatMoves';
import { WhereTo } from './WhereTo';

import { Drawer } from '@/components/drawer';

interface MoveDrawerProps {
  core: CoreClient;
  summary: StorageSummary;
  onClose: () => void;
  onStarted: (operation: CoreOperation) => void;
  /** Move back onto the kept old copy. */
  toOldCopy?: boolean;
}

type FieldErrors = Partial<Record<DraftField, string>>;

/** The fields to mark: format problems once a check was tried, core's field refusals, a missing variable. */
function errorsOf(draft: MoveDraft, check: Check, tried: boolean, key: string): FieldErrors {
  const errors: FieldErrors = tried ? draftProblems(draft) : {};
  if (check.state === 'refused' && check.key === key) Object.assign(errors, fieldsFromCore(check.fields));
  if (check.state === 'done' && check.key === key) {
    const missing = missingVariable(check.result, { keyIdEnv: draft.keyIdEnv, secretEnv: draft.secretEnv });
    if (missing) errors[missing.field] = 'Not set on this server.';
  }
  return errors;
}

/** Why Continue is not open yet on Where to; null once the check passed for these fields. */
function whereWhyNot(flow: MoveFlow): string | null {
  if (flow.pass) return null;
  if (!flow.draft.kind) return 'Pick a place first.';
  const { check, key } = flow;
  const current = check.state !== 'idle' && check.state !== 'running' && check.key === key;
  if (current) return 'Fix the problem, then check again.';
  return 'Check the connection first.';
}

/** Moves focus to what the new stage starts with: its title, the typed ID, or Continue after Back. */
function useStageFocus(stage: Stage) {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const target = { where: '[data-testid="move-continue"]', what: '#move-what-title', confirm: '#move-confirm-typed' };
    document.querySelector<HTMLElement>(target[stage])?.focus();
  }, [stage]);
}

/** Move back opens at Confirm before its plan is read: the typed ID takes focus once the plan shows. */
function useOldCopyFocus(flow: MoveFlow) {
  const shown = flow.toOldCopy && flow.stage === 'confirm' && flow.ready !== null;
  useEffect(() => {
    if (shown) document.querySelector<HTMLElement>('#move-confirm-typed')?.focus();
  }, [shown]);
}

function Where({ flow, siteId, current }: { flow: MoveFlow; siteId: string; current: StorageKind }) {
  const { draft, check, key } = flow;
  const pick = (kind: StorageKind) => flow.setDraft((d) => ({ ...d, kind }));
  const setField = (field: DraftField, value: string) => flow.setDraft((d) => ({ ...d, [field]: value }));
  const onCheck = () => {
    flow.setTried(true);
    const target = targetOf(draft);
    if (!target || Object.keys(draftProblems(draft)).length > 0) return;
    void flow.runCheck(target, key);
  };
  return (
    <div className="grid gap-5" data-testid="move-step-where">
      <WhereTo siteId={siteId} current={current} picked={draft.kind} onPick={pick} />
      <TargetFields draft={draft} errors={errorsOf(draft, check, flow.tried, key)} onField={setField} />
      {draft.kind ? (
        <TargetCheck
          check={check}
          stale={check.state !== 'idle' && check.key !== key}
          draft={draft}
          siteId={siteId}
          onCheck={onCheck}
        />
      ) : null}
    </div>
  );
}

function footerOf(flow: MoveFlow, onClose: () => void): ReactNode {
  const back = { label: 'Back' as const, onClick: flow.back };
  const cancel = { label: 'Cancel' as const, onClick: onClose };
  if (flow.stage === 'where') {
    return <StepFooter left={cancel} label="Continue" why={whereWhyNot(flow)} onGo={flow.toWhat} />;
  }
  if (flow.stage === 'what') {
    const left = flow.toOldCopy ? cancel : back;
    return <StepFooter left={left} label="Continue" why={whatWhyNot(flow)} onGo={flow.toConfirm} />;
  }
  const busy = flow.start.state === 'starting';
  const label = flow.toOldCopy ? 'Move back' : 'Move storage';
  return <StepFooter left={back} label={label} why={confirmWhyNot(flow)} busy={busy} onGo={flow.begin} />;
}

function bodyOf(flow: MoveFlow, summary: StorageSummary): ReactNode {
  if (flow.stage === 'where') return <Where flow={flow} siteId={summary.site} current={summary.kind} />;
  if (flow.stage === 'what' || !flow.ready)
    return <WhatMoves site={summary.site} read={flow.plan} onRetry={flow.readPlan} />;
  return (
    <Confirm
      plan={flow.ready}
      pausePublishing={flow.pausePublishing}
      typed={flow.typed}
      start={flow.start}
      onPause={flow.setPausePublishing}
      onTyped={flow.setTyped}
    />
  );
}

/** "Move learn’s storage"; "Move learn back to this server’s disk" for a move back. */
function titleOf(summary: StorageSummary, toOldCopy: boolean): string {
  if (!toOldCopy || !summary.previous) return `Move ${summary.site}’s storage`;
  return `Move ${summary.site} back to ${KIND_NAME[summary.previous.kind]}`;
}

export function MoveDrawer({ core, summary, onClose, onStarted, toOldCopy = false }: MoveDrawerProps) {
  const flow = useMoveFlow(core, summary.site, onStarted, toOldCopy);
  useStageFocus(flow.stage);
  useOldCopyFocus(flow);
  return (
    <Drawer
      title={titleOf(summary, toOldCopy)}
      onClose={onClose}
      head={<Stepper current={STAGE_STEP[flow.stage]} />}
      testId="move-drawer"
      initialFocus={toOldCopy ? undefined : 'input[name="move-kind"]:not(:disabled)'}
      footer={footerOf(flow, onClose)}
    >
      {bodyOf(flow, summary)}
    </Drawer>
  );
}
