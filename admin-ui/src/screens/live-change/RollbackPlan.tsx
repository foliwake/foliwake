// What a rollback changes on live, as the confirmation shows it: first whether every page changes (a shared
// header or footer, or the code, differs from live) with how many pages that is, then each page with its
// proof mark (Changed, Back, Off, Moved) and the code. "Other pages stay as they are" is said only when it
// is true: when neither a shared part nor the code changes.
import type { ReactNode } from 'react';

import type { RollbackChanges, RollbackPageChange } from '../../api/core';
import { plural } from '../shared';
import { PAGE_MARK, emptinessText, everyPageText, pageChangeText, redirectsText, shortCode } from './texts';

import { ICON, PAGE_STATE_ICON } from '@/components/icons';
import { CaretMark, DeleMark } from '@/components/proof-marks';
import { cn } from '@/lib/utils';

/** «Every page changes (8):» in bold, then the rest of the sentence. */
export function EveryPageLine({ text, className }: { text: string; className?: string }) {
  const cut = text.indexOf(': ');
  return (
    <span className={className}>
      <strong className="font-semibold">{text.slice(0, cut + 1)}</strong>
      {text.slice(cut + 1)}
    </span>
  );
}

function EveryPageWarning({ text }: { text: string }) {
  return (
    <p
      className="bg-mark-surface border-mark/30 flex items-start gap-2.5 rounded-md border px-3.5 py-3"
      data-testid="rollback-every-page"
    >
      <ICON.shared className="text-mark mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <EveryPageLine text={text} />
    </p>
  );
}

function Mark({ change }: { change: RollbackPageChange['change'] }) {
  const Glyph = change === 'removed' ? DeleMark : change === 'moved' ? PAGE_STATE_ICON.moved : CaretMark;
  return (
    <span className="text-mark inline-flex shrink-0 items-center gap-1 text-xs font-semibold" data-mark={change}>
      <Glyph className="size-4" aria-hidden="true" />
      {PAGE_MARK[change]}
    </span>
  );
}

function PageRow({ page }: { page: RollbackPageChange }) {
  const where = page.shared ? (
    <span className="text-muted-foreground inline-flex items-center gap-1 rounded-sm border px-1.5 text-xs">
      <ICON.shared className="size-3" aria-hidden="true" />
      on every page
    </span>
  ) : (
    <span className="text-muted-foreground font-mono text-xs">{page.path}</span>
  );
  return (
    <li
      className="flex min-h-10 items-center justify-between gap-3"
      data-change={page.change}
      data-shared={page.shared ?? undefined}
    >
      <span className="min-w-0 wrap-anywhere">
        <span className="font-semibold">{page.title ?? page.path}</span> {where}
        <span className="sr-only"> {pageChangeText(page)}</span>
      </span>
      <Mark change={page.change} />
    </li>
  );
}

interface GroupProps {
  title: string;
  children: ReactNode;
  testId?: string;
  codeChanges?: boolean;
  /** A long list scrolls inside the dialog; the code row below it stays in view. */
  scroll?: boolean;
}

function Group({ title, children, testId, codeChanges, scroll = false }: GroupProps) {
  const code = codeChanges === undefined ? undefined : String(codeChanges);
  return (
    <div className="grid gap-0.5 px-3.5 py-2.5" data-testid={testId} data-code-changes={code}>
      <h3 className="text-muted-foreground text-xs font-semibold">{title}</h3>
      <ul className={cn('grid', scroll && 'max-h-72 overflow-y-auto')}>{children}</ul>
    </div>
  );
}

function CodeRow({ code }: { code: RollbackChanges['code'] }) {
  if (!code.changes) {
    return <li className="text-muted-foreground flex min-h-10 items-center">Stays as it is</li>;
  }
  return (
    <li className="text-process flex min-h-10 items-center justify-between gap-3">
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <ICON.code className="size-4" aria-hidden="true" />
        Back to <code className="font-mono text-xs">{shortCode(code.to)}</code> from{' '}
        <code className="font-mono text-xs">{shortCode(code.live)}</code>
      </span>
      <Mark change="changed" />
    </li>
  );
}

/** Which pages of live change: none (there are none), every one, or only those that are listed. */
function PagesLine({ plan, liveHost }: { plan: RollbackChanges; liveHost: string }) {
  const everyPage = everyPageText(plan);
  if (everyPage) return <EveryPageWarning text={everyPage} />;
  if (plan.pagesAfter === 0) return null;
  const count = plan.pages.length;
  const changes = `On ${liveHost}, ${plural(count, 'page')} ${count === 1 ? 'changes' : 'change'}.`;
  return (
    <p data-testid="rollback-only-listed">
      {count === 0 ? `No page of ${liveHost} changes.` : `${changes} Other pages stay as they are.`}
    </p>
  );
}

/** The changes of a rollback that changes something (see changesNothing). */
export function PlanChanges({ plan, liveHost }: { plan: RollbackChanges; liveHost: string }) {
  const count = plan.pages.length;
  const emptiness = emptinessText(plan);
  const redirects = redirectsText(plan);
  return (
    <div className="grid gap-3" data-testid="rollback-changes">
      <PagesLine plan={plan} liveHost={liveHost} />
      {emptiness ? <p data-testid="rollback-emptiness">{emptiness}</p> : null}
      {redirects ? <p data-testid="rollback-redirects">{redirects}</p> : null}
      <div className="bg-card grid divide-y rounded-md border">
        {count ? (
          <Group title="Pages" scroll>
            {plan.pages.map((page) => (
              <PageRow key={page.id} page={page} />
            ))}
          </Group>
        ) : null}
        <Group title="Code" testId="rollback-code" codeChanges={plan.code.changes}>
          <CodeRow code={plan.code} />
        </Group>
      </div>
    </div>
  );
}
