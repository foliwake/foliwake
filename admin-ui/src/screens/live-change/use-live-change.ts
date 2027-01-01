// A change to live started from a screen (a rollback or an unpublish) as a core operation: submitted
// once, then read every 1.5 s until it ends; `onFinished` runs once when it does, so the screen reads
// its state again. Also what the signed-in account may do on the site (`sites.access`).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { CoreClient, type CoreOperation, type SiteAccess } from '../../api/core';
import { useApp } from '../../app-context';
import { isActive, isStopped } from '../../operation-state';

const POLL_MS = 1500;

/** `offline`: a rollback to a version without pages. */
export type LiveChangeKind = 'rollback' | 'offline' | 'unpublish';

export interface LiveChange {
  kind: LiveChangeKind;
  /** What changes, in words: «version 4», «About us». */
  what: string;
  /** When it was asked for (the result slot shows the newest result). */
  startedAt: string;
  operation: CoreOperation | null;
  /** The request itself failed (the server refused it before it became an operation). */
  error: { code: string; message: string } | null;
}

/** The core client of the dashboard's API. */
export function useCore(): CoreClient {
  const { api } = useApp();
  return useMemo(() => new CoreClient(api), [api]);
}

export interface SiteAccessRead {
  /** Null until read, and when the server cannot say. */
  access: SiteAccess | null;
  isFailed: boolean;
  readAgain: () => void;
}

/** What the account may do on the site, with a way to ask again when the read failed. */
export function useSiteAccessRead(siteId: string): SiteAccessRead {
  const core = useCore();
  const [read, setRead] = useState<Omit<SiteAccessRead, 'readAgain'>>({ access: null, isFailed: false });
  const [mark, setMark] = useState(0);
  useEffect(() => {
    let active = true;
    core.access(siteId).then(
      (access) => active && setRead({ access, isFailed: false }),
      () => active && setRead({ access: null, isFailed: true }),
    );
    return () => {
      active = false;
    };
  }, [core, siteId, mark]);
  const readAgain = useCallback(() => setMark((now) => now + 1), []);
  return { ...read, readAgain };
}

/** What the account may do on the site; null until read, and when the server cannot say. */
export const useSiteAccess = (siteId: string): SiteAccess | null => useSiteAccessRead(siteId).access;

const errorOf = (e: unknown) => ({
  code: (e as { code?: string }).code ?? 'ERROR',
  message: e instanceof Error ? e.message : String(e),
});

function useFollow(
  siteId: string,
  change: LiveChange | null,
  setChange: (update: (c: LiveChange | null) => LiveChange | null) => void,
  onFinished: () => void,
) {
  const core = useCore();
  const finished = useRef(onFinished);
  finished.current = onFinished;
  const operation = change?.operation ?? null;
  const running = operation !== null && isActive(operation);
  useEffect(() => {
    if (!operation || !running) return undefined;
    const timer = window.setInterval(() => {
      core.operation(siteId, operation.id).then(
        (next) => {
          setChange((c) => (c?.operation?.id === next.id ? { ...c, operation: next } : c));
          if (!isActive(next)) finished.current();
        },
        () => undefined,
      );
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [core, siteId, operation, running, setChange]);
}

export function useLiveChange(siteId: string, onFinished: () => void) {
  const core = useCore();
  const [change, setChange] = useState<LiveChange | null>(null);
  useFollow(siteId, change, setChange, onFinished);
  const start = useCallback(
    async (kind: LiveChangeKind, what: string, submit: () => Promise<CoreOperation>) => {
      const startedAt = new Date().toISOString();
      setChange({ kind, what, startedAt, operation: null, error: null });
      try {
        const operation = await submit();
        setChange((c) => (c?.startedAt === startedAt ? { ...c, operation } : c));
        if (!isActive(operation)) onFinished();
      } catch (e) {
        setChange((c) => (c?.startedAt === startedAt ? { ...c, error: errorOf(e) } : c));
      }
    },
    [onFinished],
  );
  /** Reads the operation again, after a recovery settled it. */
  const operationId = change?.operation?.id ?? null;
  const reread = useCallback(async () => {
    if (!operationId) return;
    const next = await core.operation(siteId, operationId).catch(() => null);
    if (!next) return;
    setChange((c) => (c?.operation?.id === next.id ? { ...c, operation: next } : c));
    if (!isStopped(next) && !isActive(next)) onFinished();
  }, [core, siteId, operationId, onFinished]);
  const dismiss = useCallback(() => setChange(null), []);
  const running = change !== null && change.error === null && (change.operation === null || isActive(change.operation));
  return { change, start, reread, dismiss, running };
}

export type LiveChangeState = ReturnType<typeof useLiveChange>;
