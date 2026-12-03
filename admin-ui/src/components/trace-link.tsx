// The trace of an operation or a job (recorded only while the server exports traces): a link to it
// when the server has a trace URL template (FOLIWAKE_TRACE_URL_TEMPLATE, e.g. Jaeger), otherwise its ID
// with a copy button. A link only: the dashboard never fetches the trace (its CSP allows no other origin).
import { ExternalLink } from 'lucide-react';

import type { Trace } from '../api/types';
import { CopyButton } from './copy-button';

import { linkClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

/** "Trace" as a link to the trace, or "Trace <id> Copy"; nothing when no trace was recorded. */
export function TraceLink({ trace }: { trace: Trace | null | undefined }) {
  if (!trace) return null;
  if (trace.url) {
    return (
      <a
        className={cn(linkClass, 'inline-flex items-center gap-1 text-xs')}
        href={trace.url}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="trace-link"
        title={`Trace ${trace.id}`}
      >
        Trace
        <span className="sr-only"> {trace.id} (opens in a new tab)</span>
        <ExternalLink className="size-3" aria-hidden="true" />
      </a>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs" data-testid="trace-id">
      <span className="text-muted-foreground">Trace</span>
      <code className="font-mono break-all">{trace.id}</code>
      <CopyButton text={trace.id} label="trace ID" />
    </span>
  );
}
