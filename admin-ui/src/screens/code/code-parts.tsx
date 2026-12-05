// The pieces of the Code screen's strip: a commit, the register mark and line, the step figure, the
// release sheet (a proof with cyan crop marks while it waits, the printed sheet once live), a station's
// Details fold, and the confirmation dialog of Release and of making the previous code live.
import type { ReactNode } from 'react';

import { commitUrl, fullSha } from '@/lib/commit';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { linkClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

import type { StepFigure } from '@/lib/time';

/** A commit as a cyan chip; a link on a GitHub/GitLab-style https repository. */
export function Commit({
  revision,
  repository,
}: {
  revision: string | null | undefined;
  repository: string | null | undefined;
}) {
  const full = fullSha(revision);
  if (!full) return <span className="text-muted-foreground">unknown commit</span>;
  const href = commitUrl(revision, repository);
  const chip = 'bg-process-surface text-process rounded-sm px-1.5 py-0.5 font-mono text-xs font-semibold';
  const label = <span className={chip}>{full.slice(0, 7)}</span>;
  if (!href) return <span title={full}>{label}</span>;
  return (
    <a className="underline-offset-4 hover:underline" href={href} target="_blank" rel="noreferrer" title={full}>
      {label}
    </a>
  );
}

export type RegisterTone = 'code' | 'quiet' | 'done' | 'ink';

/** The register mark at the start of a station: a crosshair on a circle. */
export function RegisterMark({ tone = 'ink' }: { tone?: RegisterTone }) {
  return (
    <svg className="code-reg-mark" data-tone={tone} viewBox="0 0 28 28" aria-hidden="true">
      <circle cx="14" cy="14" r="7" />
      <path d="M14 2v24 M2 14h24" />
    </svg>
  );
}

export type SegmentState = 'waiting' | 'done' | 'none';

/** The line from one station to the next; a waiting release marks it in vermilion with a label. */
export function RegisterLine({ tone, state, label }: { tone?: RegisterTone; state?: SegmentState; label?: string }) {
  return (
    <div className="code-reg">
      <RegisterMark tone={tone} />
      {state ? (
        <span className="code-seg" data-state={state}>
          {label ? <span className="code-seg-label">{label}</span> : null}
        </span>
      ) : null}
    </div>
  );
}

/** The serif figure of a station ("09:31 pushed today"); `zero` greys it. */
export function Figure({ value, zero = false }: { value: StepFigure; zero?: boolean }) {
  return (
    <p className={cn('code-figure', zero && 'is-zero')}>
      {value.figure}
      <span className="code-unit">{value.unit}</span>
    </p>
  );
}

/** A release drawn as a sheet: `proof` while it waits (cyan crop marks), `print` once live. */
export function Slip({ kind, title, children }: { kind: 'proof' | 'print'; title: ReactNode; children: ReactNode }) {
  return (
    <div className={cn('code-slip', kind === 'proof' ? 'is-proof' : 'is-print')}>
      {kind === 'proof' ? <span className="code-crop" aria-hidden="true" /> : null}
      <p className="text-[0.9375rem] leading-snug font-semibold">{title}</p>
      <p className="text-muted-foreground flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[0.8125rem]">{children}</p>
    </div>
  );
}

const detailsListClass = cn(
  'mt-2 grid grid-cols-[6.5rem_minmax(0,1fr)] text-[0.8125rem]',
  '[&>dd]:min-w-0 [&>dd]:py-1.5 [&>dd]:break-all [&>dt]:text-muted-foreground [&>dt]:py-1.5',
);

/** A station's technical data, folded. */
export function Details({ children }: { children: ReactNode }) {
  return (
    <details className="mt-auto pt-1 [&>summary]:w-fit [&>summary]:cursor-pointer">
      <summary className="text-muted-foreground min-h-6 text-[0.8125rem] font-medium pointer-coarse:min-h-11">
        Details
      </summary>
      <dl className={detailsListClass}>{children}</dl>
    </details>
  );
}

/** A link-styled button inside a station (Make previous code live…). */
export const stationLinkClass = cn(
  linkClass,
  'inline-flex min-h-6 cursor-pointer items-center gap-1 pointer-coarse:min-h-11',
);

interface ConfirmProps {
  title: string;
  testId: string;
  confirmTestId: string;
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
  children: ReactNode;
}

/** A confirmation dialog: Cancel has the focus; the action closes the dialog, then runs. */
export function Confirm({ title, testId, confirmTestId, confirmLabel, onConfirm, onClose, children }: ConfirmProps) {
  const confirm = () => {
    onClose();
    onConfirm();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-testid={testId} initialFocus="[data-cancel]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-3 text-sm">{children}</div>
        <DialogFooter>
          <Button type="button" variant="outline" data-cancel onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" data-testid={confirmTestId} onClick={confirm}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
