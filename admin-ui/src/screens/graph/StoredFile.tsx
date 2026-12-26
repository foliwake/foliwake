// One stored object of a selected card: its names, its key with a button to copy it, and how it is.
import type { GraphNode } from '../../api/storage-graph-types';
import { stateOf } from './drawn-graph';
import { sizeText, stateText } from './graph-text';

import { CopyButton } from '@/components/copy-button';
import { monoClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

export function StoredFile({ node, removed }: { node: GraphNode; removed: boolean }) {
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
