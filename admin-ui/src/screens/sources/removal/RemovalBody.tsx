// What the dialog of a removal shows in each state of its run: the plan and the question, the steps while they are
// made, and how it ended.
import { type FormEvent, useId } from 'react';

import { RecoverAction } from '../../../recovery/RecoverAction';
import { StepList } from '../../storage/run/StepList';
import { PlanView, Refusals, Warnings } from './PlanView';
import { isRepair } from './plan-steps';
import type { RemovalState, RemovalView } from './removal-run';
import { againText, doneText, endText, statusText, stepLines, thenText } from './removal-texts';

import { ProblemList } from '@/components/problem-list';
import { Spinner } from '@/components/spinner';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Input } from '@/components/ui/input';
import { codeClass } from '@/lib/classes';

type Asking = Extract<RemovalState, { at: 'asking' }>;
type Working = Extract<RemovalState, { at: 'working' }>;
type Stopped = Extract<RemovalState, { at: 'stopped' }>;
type Ended = Extract<RemovalState, { at: 'ended' }>;
type Failed = Extract<RemovalState, { at: 'failed' }>;

const NEVER_PUBLISHES = 'Live is not changed: nothing is published.';

/** The answer to the question of a removal: the id typed, so a wrong key or a yes to a repair does not agree to it. */
export interface TypedId {
  formId: string;
  text: string;
  setText: (text: string) => void;
  isRight: boolean;
}

interface BodyProps<S extends RemovalState> {
  view: RemovalView;
  state: S;
}

function Lead({ state, notice }: { state: Asking; notice: string | null }) {
  const again = againText(state);
  if (again === null) return null;
  return (
    <Alert variant={state.again === 'changed' ? 'warning' : 'info'} data-testid="removal-again">
      <AlertDescription className="wrap-anywhere">
        <p>
          <strong>{again}</strong>
        </p>
        {notice ? <p>{notice}</p> : null}
      </AlertDescription>
    </Alert>
  );
}

function TypedQuestion({ source, typed, onYes }: { source: string; typed: TypedId; onYes: () => void }) {
  const inputId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (typed.isRight) onYes();
  };
  return (
    <form id={typed.formId} onSubmit={submit} className="grid gap-1">
      <label htmlFor={inputId}>
        Type the source id <code className={codeClass}>{source}</code> to confirm. This cannot be undone.
      </label>
      <Input
        id={inputId}
        value={typed.text}
        onChange={(event) => typed.setText(event.target.value)}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        data-testid="removal-confirm-id"
      />
    </form>
  );
}

function AskingBody({ view, state, typed, onYes }: BodyProps<Asking> & { typed: TypedId; onYes: () => void }) {
  const { plan } = state;
  const planView = <PlanView plan={plan} lead={<Lead state={state} notice={view.notice} />} />;
  if (isRepair(plan)) return planView;
  return (
    <>
      {planView}
      <p className="text-muted-foreground">
        {thenText(plan)} {NEVER_PUBLISHES}
      </p>
      <TypedQuestion source={plan.source} typed={typed} onYes={onYes} />
    </>
  );
}

function Steps({ view }: { view: RemovalView }) {
  return <StepList steps={stepLines(view)} testId="removal-steps" />;
}

function WorkingBody({ view, state }: BodyProps<Working>) {
  return (
    <>
      {state.step === 'repair' ? <Waiting text={statusText(view)} /> : <Steps view={view} />}
      {view.notice ? <p>{view.notice}</p> : null}
      <p className="text-muted-foreground">
        It goes on while you use the dashboard. If you close this page, go on later from Sources. {NEVER_PUBLISHES}
      </p>
    </>
  );
}

/** The run reads the operation itself, so nothing has to be told once it is finished. */
function StoppedBody({ view, state: { plan, preview } }: BodyProps<Stopped>) {
  return (
    <>
      {plan.retired ? <Steps view={view} /> : null}
      <p>
        <strong>A preview stopped halfway.</strong> Finish it first. Then the plan is read again, and you go on from
        there.
      </p>
      <RecoverAction siteId={plan.site} target={{ kind: 'operation', id: preview.id }} onSettled={() => undefined} />
    </>
  );
}

function Waiting({ text }: { text: string }) {
  return (
    <p className="flex items-center gap-2">
      <Spinner className="size-4" /> {text}
    </p>
  );
}

/** What was done before it was blocked is said first. */
function BlockedBody({ view, state }: BodyProps<Ended>) {
  const done = doneText(view.steps);
  return (
    <>
      {done ? <p data-testid="removal-done-before">{done}</p> : null}
      {view.notice ? <p>{view.notice}</p> : null}
      <p>{endText(state.plan, 'blocked')}</p>
      <Refusals plan={state.plan} />
      {done ? null : <p className="text-muted-foreground">Nothing was changed by this.</p>}
    </>
  );
}

function EndedBody({ view, state }: BodyProps<Ended>) {
  const { plan, outcome } = state;
  if (outcome === 'blocked') return <BlockedBody view={view} state={state} />;
  return (
    <>
      <Steps view={view} />
      <p>
        <strong>{endText(plan, outcome)}</strong> {NEVER_PUBLISHES}
      </p>
      {plan.preview?.problem ? (
        <p className="wrap-anywhere" data-testid="removal-difference">
          {plan.preview.problem}
        </p>
      ) : null}
      <Warnings warnings={plan.warnings} />
      <PreviewProblems view={view} />
    </>
  );
}

function PreviewProblems({ view }: { view: RemovalView }) {
  const problems = view.preview?.problems ?? [];
  return problems.length === 0 ? null : <ProblemList problems={problems} testId="removal-problems" />;
}

function FailedBody({ view, state }: BodyProps<Failed>) {
  const { error } = state;
  return (
    <>
      {state.plan?.retired ? <Steps view={view} /> : null}
      <Alert variant="destructive" data-testid="removal-failed" data-code={error.code}>
        <AlertDescription className="wrap-anywhere">
          <p>
            {error.message} <span className={codeClass}>{error.code}</span>
          </p>
          <p>What was done stays, and nothing is made again by itself. Look at the plan of now to go on.</p>
        </AlertDescription>
      </Alert>
      <PreviewProblems view={view} />
    </>
  );
}

/** The body of the dialog in the state of now. */
export function RemovalBody({ view, typed, onYes }: { view: RemovalView; typed: TypedId; onYes: () => void }) {
  const { state } = view;
  switch (state.at) {
    case 'reading':
      return <Waiting text={statusText(view)} />;
    case 'asking':
      return <AskingBody view={view} state={state} typed={typed} onYes={onYes} />;
    case 'working':
      return <WorkingBody view={view} state={state} />;
    case 'stopped':
      return <StoppedBody view={view} state={state} />;
    case 'ended':
      return <EndedBody view={view} state={state} />;
    case 'failed':
      return <FailedBody view={view} state={state} />;
  }
}
