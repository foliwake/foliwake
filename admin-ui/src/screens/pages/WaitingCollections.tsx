// Above the pages: the collections that wait in the preview for their publication, each with its records and the command
// that publishes it. Asked for only when the preview has lookups. An answer that fails leaves the lines out.
import { useEffect, useState } from 'react';

import type { WaitingCollection } from '../../api/collections-types';
import type { CoreClient } from '../../api/core';
import { CommandLine } from '../../components/command-line';
import { useSiteAccess } from '../live-change/use-live-change';
import type { SitePath } from '../path/use-site-path';
import { collectionLine, publishCommand, recordLines } from './collection-words';

function useWaiting(core: CoreClient, site: string, releases: string | null): WaitingCollection[] {
  const [waiting, setWaiting] = useState<WaitingCollection[]>([]);
  useEffect(() => {
    let isShown = true;
    setWaiting([]);
    if (releases === null) return;
    core.collections(site).then(
      ({ collections = [] }) => isShown && setWaiting(collections.flatMap((item) => item.waiting ?? [])),
      () => {},
    );
    return () => {
      isShown = false;
    };
  }, [core, site, releases]);
  return waiting;
}

interface ListProps {
  site: string;
  preview: string;
  waiting: WaitingCollection[];
}

/** The command is shown to who may publish alone; the records to everybody who reads the site. */
function WaitingList({ site, preview, waiting }: ListProps) {
  const mayPublish = useSiteAccess(site)?.actions['publish.live'] === true;
  return (
    <div className="grid gap-2 border-b px-4 py-3 text-sm md:px-5" data-testid="waiting-collections">
      {waiting.map((item) => {
        const lines = recordLines(item);
        const canPublish = mayPublish && !item.isWithdrawn;
        if (lines.length === 0 && !canPublish) return <p key={item.name}>{collectionLine(item)}</p>;
        return (
          <details key={item.name}>
            <summary>{collectionLine(item)}</summary>
            {lines.map((line) => (
              <p key={line} className="text-muted-foreground break-words">
                {line}
              </p>
            ))}
            {canPublish ? <CommandLine command={publishCommand(site, item.name, preview)} /> : null}
          </details>
        );
      })}
    </div>
  );
}

export function WaitingCollections({ core, site, view }: { core: CoreClient; site: string; view: SitePath['view'] }) {
  const preview = view?.preview ?? null;
  const releases = preview?.hasCollections ? `${preview.release} ${view?.live?.release}` : null;
  const waiting = useWaiting(core, site, releases);
  if (preview === null || waiting.length === 0) return null;
  return <WaitingList site={site} preview={preview.release} waiting={waiting} />;
}
