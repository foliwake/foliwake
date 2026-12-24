// The bar over the page rows while pages are chosen for the storage graph: how many of five, Clear, Cancel and
// "Show storage graph"; and the button that starts choosing.
import { MAX_GRAPH_PAGES } from '../../api/storage-graph-types';
import type { GraphPick } from './use-graph-pick';

import { ICON } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { textButtonClass } from '@/lib/classes';

/** In the screen's header: starts choosing, and brings the list into view. */
export function GraphPickStart({ pick }: { pick: GraphPick }) {
  const start = () => {
    pick.start();
    document.getElementById('pages-list')?.scrollIntoView({ block: 'start' });
  };
  return (
    <Button variant="outline" size="sm" className="pointer-coarse:h-11" onClick={start} data-testid="graph-pick-start">
      <ICON.storage aria-hidden="true" />
      Storage graph…
    </Button>
  );
}

export function GraphPickBar({ pick }: { pick: GraphPick }) {
  const chosen = pick.pages.length;
  return (
    <div className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-2" data-testid="graph-pick-bar">
      <span className="flex flex-wrap items-center gap-x-4 text-sm">
        <span aria-live="polite">
          <strong className="font-semibold">
            {chosen} of {MAX_GRAPH_PAGES} pages selected
          </strong>
          {chosen === 0 ? ' · tick the pages whose storage you want to see' : null}
          {pick.full ? ' · untick one to choose another' : null}
        </span>
        {chosen > 0 ? (
          <button type="button" className={textButtonClass} onClick={pick.clear}>
            Clear
          </button>
        ) : null}
      </span>
      <span className="flex items-center gap-2">
        <Button variant="ghost" size="sm" className="pointer-coarse:h-11" onClick={pick.stop}>
          Cancel
        </Button>
        {pick.href === null ? (
          <Button size="sm" className="pointer-coarse:h-11" disabled>
            <ICON.storage aria-hidden="true" />
            Show storage graph
          </Button>
        ) : (
          <Button size="sm" className="pointer-coarse:h-11" asChild>
            <a href={pick.href} data-testid="show-storage-graph">
              <ICON.storage aria-hidden="true" />
              Show storage graph
            </a>
          </Button>
        )}
      </span>
    </div>
  );
}
