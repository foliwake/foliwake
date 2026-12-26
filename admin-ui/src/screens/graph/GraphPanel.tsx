// What the selected card stands for: its state, the pages that use it, why it is kept and its storage keys. Beside
// the canvas on a wide window, in a drawer below 1024 px.
import type { GraphNode, StorageGraph } from '../../api/storage-graph-types';
import { type Card, type PageUses, stateOf, versionsOf } from './drawn-graph';
import { CatalogNow, WhatWasBound } from './ItemFacts';
import { versionChange } from './graph-item-text';
import { ChangeBadge, StateLine } from './GraphCard';
import { Part } from './GraphPart';
import { cardTitle, keptBy, keptByScope, kindName, kindNote, problemTexts, sizeText, stateText } from './graph-text';

import { CopyButton } from '@/components/copy-button';
import { monoClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const CHANGED_FIELDS: Record<string, string> = {
  rendering: 'What the page shows',
  source: 'Its source',
  markdown: 'Its Markdown',
  assets: 'Its pictures from the media catalog',
  path: 'Its address',
  title: 'Its title',
  inRelease: 'Whether the release has it',
  roles: 'What it is used as',
};

function StoredFile({ node, removed }: { node: GraphNode; removed: boolean }) {
  const state = stateOf(node);
  const size = typeof node.size === 'number' ? sizeText(node.size) : null;
  const moreNames = (node.nameCount ?? 0) - (node.names?.length ?? 0);
  const facts = [removed ? null : stateText(state), size, node.contentType].filter(Boolean).join(' · ');
  return (
    <li className="grid gap-0.5 border-b py-2 last:border-0" data-key={node.key} data-state={state}>
      {node.names?.map((name) => (
        <span key={name} className="text-sm wrap-anywhere">
          {name}
        </span>
      ))}
      {moreNames > 0 ? <span className="text-muted-foreground text-xs">and {moreNames} more names</span> : null}
      <span className={cn(monoClass, 'select-all')}>{node.key}</span>
      <span className="flex items-center justify-between gap-3 text-xs">
        <span
          className={
            (state === 'missing' || state === 'replaced') && !removed
              ? 'text-destructive font-semibold'
              : 'text-muted-foreground'
          }
        >
          {facts}
        </span>
        <CopyButton text={node.key!} label={`the key ${node.key}`} />
      </span>
    </li>
  );
}

function StorageKeys({ card }: { card: Card }) {
  const stored = card.members.filter((node) => node.key !== undefined);
  if (stored.length === 0) return null;
  // The missing ones first: they are why someone opens this list.
  const ordered = [...stored].sort((a, b) => Number(b.presence === 'missing') - Number(a.presence === 'missing'));
  return (
    <Part title={ordered.length > 1 ? `Storage keys (${ordered.length})` : 'Storage key'}>
      <ul className="max-h-80 overflow-y-auto border-y" tabIndex={ordered.length > 4 ? 0 : undefined}>
        {ordered.map((node) => (
          <StoredFile key={node.id} node={node} removed={card.change === 'removed'} />
        ))}
      </ul>
    </Part>
  );
}

function KeptBy({ card, graph }: { card: Card; graph: StorageGraph }) {
  if (!card.members.some((node) => node.referencedBy) || card.change === 'removed') return null;
  const lines = keptBy(card);
  return (
    <Part title="Kept by">
      {lines.length > 0 ? (
        <ul className="grid gap-1 text-sm" data-testid="kept-by">
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : (
        <p className="text-sm">Nothing that was looked at uses it.</p>
      )}
      <p className="text-muted-foreground text-xs">{keptByScope(graph.coverage)}</p>
    </Part>
  );
}

function PageList({ ids, graph, testId }: { ids: readonly string[]; graph: StorageGraph; testId: string }) {
  const page = (id: string) => graph.nodes.find((node) => node.id === `page:${id}`);
  return (
    <ul className="grid gap-1 text-sm" data-testid={testId}>
      {ids.map((id) => (
        <li key={id} className="flex flex-wrap items-baseline gap-x-2">
          <span>{page(id)?.label ?? id}</span>
          <span className="text-muted-foreground font-mono text-xs wrap-anywhere">{page(id)?.path}</span>
        </li>
      ))}
    </ul>
  );
}

/** The pages that use it now, and apart from them the pages that only used it in the version before. */
function UsedBy({ card, graph }: { card: Card; graph: StorageGraph }) {
  if (card.kind === 'page') return null;
  const own = card.kind === 'entry';
  return (
    <>
      {card.pages.length > 0 ? (
        <Part title={own ? 'Page' : 'Used by'}>
          <PageList ids={card.pages} graph={graph} testId="used-by" />
          {own ? null : (
            <p className="text-muted-foreground text-xs">Among the pages of this graph. Other pages can use it too.</p>
          )}
        </Part>
      ) : null}
      {card.pagesBefore.length > 0 ? (
        <Part title={own ? 'Page' : 'Used only in the version before by'}>
          <PageList ids={card.pagesBefore} graph={graph} testId="used-by-before" />
        </Part>
      ) : null}
    </>
  );
}

interface UsesProps {
  title: string;
  cards: readonly Card[];
  onSelect: (id: string) => void;
  testId: string;
}

/** Two versions of one picture have one name: the number tells them apart. */
function VersionNumber({ card }: { card: Card }) {
  const [only, ...more] = versionsOf(card);
  if (only === undefined || more.length > 0) return null;
  return <span className="text-muted-foreground font-normal">version {only.item!.version}</span>;
}

/** What a page is stored as and uses, each a way to its card: on a phone the lines run off the screen. */
function Uses({ title, cards, onSelect, testId }: UsesProps) {
  if (cards.length === 0) return null;
  return (
    <Part title={title}>
      <ul className="grid" data-testid={testId}>
        {cards.map((card) => (
          <li key={card.id} className="border-b last:border-0">
            <button
              type="button"
              className={cn(
                'hover:bg-muted/50 focus-visible:ring-ring/50 grid w-full cursor-pointer gap-0.5 py-2 text-left',
                'outline-none focus-visible:ring-[3px]',
              )}
              onClick={() => onSelect(card.id)}
            >
              <span className="flex items-center gap-2 text-sm font-medium">
                {card.kind === 'entry' ? kindName(card.kind) : cardTitle(card)}
                <VersionNumber card={card} />
                {card.change === null ? null : <ChangeBadge change={card.change} />}
              </span>
              <StateLine card={card} />
            </button>
          </li>
        ))}
      </ul>
    </Part>
  );
}

function Changes({ card, graph }: { card: Card; graph: StorageGraph }) {
  if (card.change === null) return null;
  const fields = graph.diff?.nodes.changed.find((one) => one.id === card.id)?.fields ?? [];
  const texts = { added: 'The version before did not use it.', removed: 'Only the version before used it.' };
  return (
    <Part title="Since the version before">
      <ChangeBadge change={card.change} />
      {card.change === 'changed' ? (
        <ul className="grid gap-1 text-sm">
          {fields.map((field) => (
            <li key={field}>{card.kind === 'item' ? 'Its file' : CHANGED_FIELDS[field]} changed</li>
          ))}
        </ul>
      ) : (
        <p className="text-sm">{versionChange(card, graph) ?? texts[card.change]}</p>
      )}
    </Part>
  );
}

export const panelTitle = (card: Card): string => cardTitle(card);

export interface GraphPanelProps {
  card: Card;
  graph: StorageGraph;
  /** The cards a page leads to, now and only before; null for any other card. */
  uses: PageUses | null;
  onSelect: (id: string) => void;
}

export function GraphPanel({ card, graph, uses, onSelect }: GraphPanelProps) {
  const problems = problemTexts(card, graph);
  const note = kindNote(card.kind);
  const page = card.kind === 'page' ? card.members[0]! : null;
  return (
    <div className="grid content-start gap-5" data-testid="graph-panel" data-card-id={card.id}>
      <div className="grid gap-1.5">
        <p className="text-muted-foreground text-sm">
          {kindName(card.kind)}
          {note ? `. ${note}` : ''}
        </p>
        {page ? (
          <p className="font-mono text-xs wrap-anywhere">{page.path}</p>
        ) : (
          <StateLine card={card} className="text-sm" />
        )}
        {problems.map((text) => (
          <p key={text} className="text-sm">
            {text}
          </p>
        ))}
        {card.members.length > 1 && card.kind === 'image-copy' ? (
          <p className="text-muted-foreground text-xs">
            All copies that the same pages use are shown together: the records do not say which copies come from one
            image.
          </p>
        ) : null}
      </div>
      <Changes card={card} graph={graph} />
      <WhatWasBound card={card} graph={graph} />
      <CatalogNow card={card} graph={graph} />
      <Uses title="Uses" cards={uses?.now ?? []} onSelect={onSelect} testId="graph-uses" />
      <Uses
        title="Used only in the version before"
        cards={uses?.before ?? []}
        onSelect={onSelect}
        testId="graph-uses-before"
      />
      <UsedBy card={card} graph={graph} />
      <KeptBy card={card} graph={graph} />
      <StorageKeys card={card} />
    </div>
  );
}
