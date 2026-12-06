// "Move storage…": a drawer of three steps. Step 1, Where to: the place, its fields and Check connection on
// one screen; Continue only after a check of exactly these fields passed. The copy, the switch and their
// steps are not in this version: after a pass, Continue says plainly that the move itself comes in the
// next update, and nothing is moved or changed.
import { useEffect, useMemo, useRef, useState } from 'react';

import type { CoreClient } from '../../../api/core';
import type { StorageKind, StorageSummary } from '../../../api/storage-types';
import { missingVariable } from './check-texts';
import {
  draftKey,
  draftProblems,
  EMPTY_DRAFT,
  fieldsFromCore,
  targetOf,
  type DraftField,
  type MoveDraft,
} from './move-draft';
import { NextUpdate, NextUpdateFooter } from './NextUpdate';
import { Stepper } from './Stepper';
import { TargetCheck } from './TargetCheck';
import { TargetFields } from './TargetFields';
import { passedFor, useTargetCheck, type TargetCheck as Check } from './use-target-check';
import { WhereTo } from './WhereTo';

import { Drawer } from '@/components/drawer';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface MoveDrawerProps {
  core: CoreClient;
  summary: StorageSummary;
  onClose: () => void;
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

/** Why Continue is not open yet, said next to it. */
function whyNot(draft: MoveDraft, check: Check, key: string): string {
  if (!draft.kind) return 'Pick a place first.';
  const current = check.state !== 'idle' && check.state !== 'running' && check.key === key;
  if (current) return 'Fix the problem, then check again.';
  return 'Check the connection first.';
}

function Footer(props: { pass: boolean; why: string; onClose: () => void; onContinue: () => void }) {
  return (
    <>
      <button
        type="button"
        className={cn(buttonVariants({ variant: 'outline' }), 'max-sm:h-11')}
        onClick={props.onClose}
      >
        Cancel
      </button>
      <span className="flex-1" />
      {props.pass ? null : (
        <p
          className="text-muted-foreground text-sm max-sm:order-first max-sm:basis-full"
          id="move-why-not"
          data-testid="move-why-not"
        >
          {props.why}
        </p>
      )}
      <button
        type="button"
        className={cn(buttonVariants(), 'max-sm:h-11', !props.pass && 'opacity-50')}
        aria-disabled={props.pass ? undefined : true}
        aria-describedby={props.pass ? undefined : 'move-why-not'}
        onClick={() => (props.pass ? props.onContinue() : undefined)}
        data-testid="move-continue"
      >
        Continue
      </button>
    </>
  );
}

/** Moves focus to what the new stage starts with: its title, or Continue after Back. */
function useStageFocus(stage: 'where' | 'next') {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const target = stage === 'next' ? '#move-next-title' : '[data-testid="move-continue"]';
    document.querySelector<HTMLElement>(target)?.focus();
  }, [stage]);
}

export function MoveDrawer({ core, summary, onClose }: MoveDrawerProps) {
  const [draft, setDraft] = useState<MoveDraft>(EMPTY_DRAFT);
  const [tried, setTried] = useState(false);
  const [stage, setStage] = useState<'where' | 'next'>('where');
  const { check, run } = useTargetCheck(core, summary.site);
  useStageFocus(stage);
  const key = useMemo(() => draftKey(draft), [draft]);
  const pass = passedFor(check, key);
  const next = stage === 'next' && pass;

  const pick = (kind: StorageKind) => setDraft((d) => ({ ...d, kind }));
  const setField = (field: DraftField, value: string) => setDraft((d) => ({ ...d, [field]: value }));
  const onCheck = () => {
    setTried(true);
    const target = targetOf(draft);
    if (!target || Object.keys(draftProblems(draft)).length > 0) return;
    void run(target, key);
  };
  const footer = next ? (
    <NextUpdateFooter onBack={() => setStage('where')} onClose={onClose} />
  ) : (
    <Footer pass={pass} why={whyNot(draft, check, key)} onClose={onClose} onContinue={() => setStage('next')} />
  );
  return (
    <Drawer
      title={`Move ${summary.site}’s storage`}
      onClose={onClose}
      head={<Stepper current={next ? 2 : 1} />}
      testId="move-drawer"
      initialFocus='input[name="move-kind"]:not(:disabled)'
      footer={footer}
    >
      {next ? (
        <NextUpdate summary={summary} draft={draft} />
      ) : (
        <div className="grid gap-5" data-testid="move-step-where">
          <WhereTo siteId={summary.site} current={summary.kind} picked={draft.kind} onPick={pick} />
          <TargetFields draft={draft} errors={errorsOf(draft, check, tried, key)} onField={setField} />
          {draft.kind ? (
            <TargetCheck
              check={check}
              stale={check.state !== 'idle' && check.key !== key}
              draft={draft}
              siteId={summary.site}
              onCheck={onCheck}
            />
          ) : null}
        </div>
      )}
    </Drawer>
  );
}
