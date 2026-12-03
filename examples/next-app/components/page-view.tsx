'use client';
// The app's client component around a Foliwake page: its host (labels) and its events. The demo blocks emit the
// core `ready` and `error` and their own `select`, which the app names in `events` and types in DemoEvents.
import { useState } from 'react';
import { FoliwakePage, type BlockEvents, type FoliwakeEvent, type FoliwakePageData, type FoliwakePageStatus } from '@foliwake/next/client';

type DemoEvents = BlockEvents<{ select: { selected: string[] } }>;
const DEMO_EVENTS = ['select'] as const;

export function PageView({ page }: { page: FoliwakePageData }) {
  const [status, setStatus] = useState<FoliwakePageStatus | 'idle'>('idle');
  const [log, setLog] = useState<string[]>([]);
  const onEvent = (event: FoliwakeEvent<DemoEvents>) => setLog((lines) => [`${event.type} ${event.detail.key}`, ...lines].slice(0, 20));
  return (
    <>
      <FoliwakePage<Record<never, never>, DemoEvents>
        page={page}
        host={{ shell: 'next', labels: { more: 'More' } }}
        events={DEMO_EVENTS}
        onEvent={onEvent}
        onStatus={setStatus}
        onError={(error) => setLog((lines) => [`error ${error.code}`, ...lines])}
        as="article"
        className="foliwake-page"
      />
      <p id="blocks-status" data-status={status}>Blocks: {status}</p>
      <ol className="event-log" id="event-log">{log.map((line, i) => <li key={i}>{line}</li>)}</ol>
    </>
  );
}
