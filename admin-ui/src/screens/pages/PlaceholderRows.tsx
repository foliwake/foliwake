// The placeholder rows of the Pages list: a folder being read, a folder that did not load, and the next page of
// a long folder's pages.
import type { ReactNode } from 'react';

import { plural } from '../shared';
import { CELL, INDENT, indent } from './row-parts';

import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

function WideRow({
  span,
  depth,
  children,
  className,
  testId,
}: {
  span: number;
  depth: number;
  children: ReactNode;
  className?: string;
  testId: string;
}) {
  return (
    <tr className={cn('border-b', className)} data-testid={testId}>
      <td className={cn(CELL, INDENT)} style={indent(depth)} colSpan={span}>
        {children}
      </td>
    </tr>
  );
}

export function SkeletonRow({ span, depth }: { span: number; depth: number }) {
  return (
    <WideRow span={span} depth={depth} testId="row-skeleton">
      <span className="bg-muted block h-3 w-48 max-w-full rounded-sm" aria-hidden="true" />
    </WideRow>
  );
}

export function ErrorRow({
  span,
  depth,
  label,
  message,
  onRetry,
}: {
  span: number;
  depth: number;
  label: string;
  message: string;
  onRetry: () => void;
}) {
  return (
    <WideRow span={span} depth={depth} className="bg-danger-surface" testId="folder-error">
      <span className="text-destructive text-sm" role="alert">
        {label}/ did not load: {message}.{' '}
        <button type="button" className={textButtonClass} onClick={onRetry}>
          Retry
        </button>
      </span>
    </WideRow>
  );
}

export function MoreRow({
  span,
  depth,
  label,
  count,
  onMore,
}: {
  span: number;
  depth: number;
  label: string;
  count: number;
  onMore: () => void;
}) {
  return (
    <WideRow span={span} depth={depth} testId="folder-more">
      <button type="button" className={cn(textButtonClass, 'text-sm')} onClick={onMore}>
        Show the next {plural(count, 'page')} of {label}/
      </button>
    </WideRow>
  );
}
