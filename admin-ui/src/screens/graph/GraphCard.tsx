// One card of the storage graph: what it is, its name, and its state as an icon with words. A missing object has a
// crimson frame, an x and the word; a card that changed carries the proofreader's vermilion mark and says how.
import { Handle, type Node, type NodeProps, Position } from '@xyflow/react';
import { CircleDashed, CircleX, FilePen, Lock, Minus, Plus, type LucideIcon } from 'lucide-react';

import { type Card, type CardChange, type CardKind, type CardState, isProblem } from './drawn-graph';
import { cardOverline, cardState, cardTitle, kindName } from './graph-text';

import { ICON, TONE_ICON, TONE_TEXT, type Tone } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

const KIND_ICON: Record<CardKind, LucideIcon> = {
  page: ICON.pages,
  entry: ICON.name,
  record: ICON.storage,
  body: ICON.pages,
  markdown: ICON.pages,
  'image-copy': ICON.media,
  'reference-image': ICON.media,
  'data-file': ICON.source,
  companion: ICON.deploy,
  item: ICON.media,
  original: Lock,
  uses: Lock,
  'asset-uses': Lock,
};

export const STATE_TONE: Record<CardState, Tone> = {
  ok: 'ok',
  missing: 'failed',
  replaced: 'failed',
  invalid: 'failed',
  failed: 'warning',
  absent: 'warning',
  unchecked: 'empty',
  unsupported: 'empty',
  none: 'quiet',
};

const CHANGE: Record<CardChange, { icon: LucideIcon; text: string; variant: 'changed' | 'neutral' }> = {
  added: { icon: Plus, text: 'Added', variant: 'changed' },
  changed: { icon: FilePen, text: 'Changed', variant: 'changed' },
  removed: { icon: Minus, text: 'Removed', variant: 'neutral' },
};

export function ChangeBadge({ change }: { change: CardChange }) {
  const { icon: Icon, text, variant } = CHANGE[change];
  return (
    <Badge variant={variant} data-change={change}>
      <Icon aria-hidden="true" />
      {text}
    </Badge>
  );
}

/** The state in words with its icon; nothing for what has no state of its own. */
export function StateLine({ card, className }: { card: Card; className?: string }) {
  const removed = card.change === 'removed';
  const tone = removed ? 'empty' : STATE_TONE[card.state];
  const Icon = removed ? CircleDashed : tone === 'failed' ? CircleX : TONE_ICON[tone];
  const text = card.kind === 'page' && card.state === 'none' ? card.members[0]!.path : cardState(card);
  const plain = card.state === 'none' && !removed;
  return (
    <span className={cn('flex min-w-0 items-center gap-1.5 text-xs', TONE_TEXT[tone], className)}>
      {plain ? null : <Icon aria-hidden="true" className="size-3.5 shrink-0" />}
      <span className={cn('truncate', card.kind === 'page' && plain && 'font-mono')}>{text}</span>
    </span>
  );
}

export type CardNode = Node<{ card: Card; near: boolean; dimmed: boolean; onOpen: (id: string) => void }, 'card'>;

const FRAME: Partial<Record<CardState, string>> = {
  missing: 'border-destructive bg-danger-surface',
  replaced: 'border-destructive bg-danger-surface',
  invalid: 'border-destructive bg-danger-surface',
  failed: 'border-warning',
  absent: 'border-warning',
};

function labelOf(card: Card): string {
  const change = card.change === null ? '' : `, ${CHANGE[card.change].text.toLowerCase()}`;
  const state = card.kind === 'page' && card.state === 'none' ? (card.members[0]!.path ?? '') : cardState(card);
  const what = card.kind === 'item' ? cardOverline(card) : kindName(card.kind);
  return `${what}: ${cardTitle(card)}, ${state}${change}`;
}

const HANDLE = 'opacity-0! pointer-events-none!';

export function GraphCard({ data, selected }: NodeProps<CardNode>) {
  const { card, near, dimmed, onOpen } = data;
  const KindIcon = KIND_ICON[card.kind];
  const over = cardOverline(card);
  return (
    <>
      {card.column > 0 ? <Handle type="target" position={Position.Left} className={HANDLE} /> : null}
      <button
        type="button"
        className={cn(
          'pointer-events-auto bg-card text-card-foreground grid size-full cursor-pointer content-center gap-0.5',
          'rounded-md border px-3 py-2 text-left outline-none focus-visible:ring-ring/50 focus-visible:ring-[3px]',
          'hover:border-primary transition-[opacity,border-color]',
          isProblem(card.state) && card.change !== 'removed' && FRAME[card.state],
          card.change === 'removed' && 'bg-background border-dashed',
          near && !isProblem(card.state) && 'border-primary',
          selected && 'ring-primary ring-offset-background ring-2 ring-offset-2',
          dimmed && 'opacity-45',
        )}
        aria-label={labelOf(card)}
        aria-pressed={selected}
        data-card={card.id}
        data-kind={card.kind}
        data-state={card.state}
        onClick={() => onOpen(card.id)}
      >
        <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
          <KindIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className={cn('truncate', over.includes('…') && 'font-mono')}>{over}</span>
        </span>
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm font-semibold">{cardTitle(card)}</span>
          {card.change === null ? null : <ChangeBadge change={card.change} />}
        </span>
        <StateLine card={card} />
      </button>
      {card.column < 2 ? <Handle type="source" position={Position.Right} className={HANDLE} /> : null}
    </>
  );
}
