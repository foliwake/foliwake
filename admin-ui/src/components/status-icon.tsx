// The state cluster (design 2026-11-16 §4.2): the kind of a thing in a toned circle, with a small state
// overlay. Used by operation rows and the Pages path strip. Decorative as a whole (aria-hidden): what it
// shows is always said in the text next to it.
import type { LucideIcon } from 'lucide-react';

import { ICON, TONE_CIRCLE, TONE_ICON, type Tone } from './icons';

import { cn } from '@/lib/utils';

/** Site code at rest wears its own ink (process cyan, DESIGN.md); any other state keeps the state's colours. */
function circleOf(kind: LucideIcon, tone: Tone): string {
  const atRest = tone === 'ok' || tone === 'quiet';
  return kind === ICON.code && atRest ? 'bg-process-surface text-process' : TONE_CIRCLE[tone];
}

export function StatusIcon({ kind: Kind, tone, overlay = true, className }: { kind: LucideIcon; tone: Tone; overlay?: boolean; className?: string }) {
  const Overlay = overlay ? TONE_ICON[tone] : null;
  return (
    <span aria-hidden="true" data-tone={tone} className={cn('relative flex size-8 shrink-0 items-center justify-center rounded-full', circleOf(Kind, tone), className)}>
      <Kind className="size-4" />
      {Overlay ? <Overlay className={cn('bg-card absolute -right-1 -bottom-1 size-3.5 rounded-full', tone === 'running' && 'motion-safe:animate-spin')} /> : null}
    </span>
  );
}
