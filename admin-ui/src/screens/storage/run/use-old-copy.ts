// Removing the site's kept old copy: the removal plan (`sites.removePreviousStoragePlan`, read when the dialog
// opens), the site ID typed again, the removal (`sites.removePreviousStorage` with the plan's move as
// `previous`, so another old copy than the one shown is never removed), and its operation followed until it
// ends; then the summary is read again. A removal that runs when the page opens (the summary says `removing`)
// is found among the site's operations and followed the same way.
import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError } from '../../../api/client';
import type { CoreClient } from '../../../api/core';
import type { OperationWith, RemovePreviousStorageResult } from '../../../api/storage-old-copy-types';
import type { PreviousCopy } from '../../../api/storage-types';
import { removeWhyNot, type RemovePlanRead } from './old-copy-texts';
import { isRunning, useOperation } from './use-operation';

const REMOVE_KIND = 'site.remove-old-storage';

export type RemoveStart =
  { state: 'idle' } | { state: 'starting' } | { state: 'refused'; code: string; message: string };

export type RemoveOperation = OperationWith<RemovePreviousStorageResult>;

function refusalOf(error: unknown): { code: string; message: string } {
  if (error instanceof ApiError) return { code: error.code, message: error.message };
  return { code: 'UNKNOWN', message: error instanceof Error ? error.message : 'The old copy could not be removed.' };
}

/** The removal plan, read each time the dialog opens. */
function useRemovePlan(core: CoreClient, siteId: string) {
  const [read, setRead] = useState<RemovePlanRead>({ state: 'loading' });
  const load = useCallback(async () => {
    setRead({ state: 'loading' });
    try {
      setRead({ state: 'ready', plan: await core.removePreviousStoragePlan(siteId) });
    } catch (error) {
      setRead({ state: 'failed', message: refusalOf(error).message });
    }
  }, [core, siteId]);
  return { read, load };
}

/** A removal that already runs when the page opens: the newest one among the site's operations. */
function useRunningRemoval(core: CoreClient, siteId: string, removing: boolean, known: boolean) {
  const [found, setFound] = useState<string | null>(null);
  useEffect(() => {
    if (!removing || known) return;
    let gone = false;
    core.operations(siteId, 20).then(
      ({ operations }) => {
        const removal = operations.find((operation) => operation.kind === REMOVE_KIND);
        if (!gone && removal) setFound(removal.id);
      },
      () => undefined, // The panel still says the copy is being removed; a reload looks again.
    );
    return () => void (gone = true);
  }, [core, siteId, removing, known]);
  return found;
}

/** Reads the summary again once the removal's operation ended (once per operation). */
function useSettledRemoval(operation: RemoveOperation | null, onChanged: () => void) {
  const told = useRef<string | null>(null);
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const ended = operation !== null && !isRunning(operation);
  useEffect(() => {
    if (!ended || !operation || told.current === operation.id) return;
    told.current = operation.id;
    changed.current();
  }, [ended, operation]);
}

export function useOldCopy(core: CoreClient, siteId: string, previous: PreviousCopy | null, onChanged: () => void) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [start, setStart] = useState<RemoveStart>({ state: 'idle' });
  const [started, setStarted] = useState<{ id: string; attempt: number } | null>(null);
  // Taken at the click, before React draws the button busy: a second click sends nothing.
  const locked = useRef(false);
  const plan = useRemovePlan(core, siteId);
  const found = useRunningRemoval(core, siteId, previous?.state === 'removing', started !== null);
  const operation = useOperation<RemovePreviousStorageResult>(core, siteId, started?.id ?? found, started?.attempt);
  useSettledRemoval(operation, onChanged);

  const show = () => {
    setTyped('');
    setStart({ state: 'idle' });
    setOpen(true);
    void plan.load();
  };
  const remove = async () => {
    const read = plan.read;
    if (read.state !== 'ready' || removeWhyNot(read, typed) !== null || locked.current) return;
    locked.current = true;
    setStart({ state: 'starting' });
    try {
      const input = { site: siteId, confirm: typed.trim(), previous: read.plan.previous.move };
      const { id } = await core.removePreviousStorage(input);
      setStarted((before) => ({ id, attempt: (before?.attempt ?? 0) + 1 }));
      setStart({ state: 'idle' });
      setOpen(false);
      onChanged();
    } catch (error) {
      setStart({ state: 'refused', ...refusalOf(error) });
    }
    locked.current = false;
  };

  const dialog = { open, plan: plan.read, typed, start, setTyped, close: () => setOpen(false) };
  return { dialog, operation, show, remove: () => void remove() };
}

export type OldCopyRemoval = ReturnType<typeof useOldCopy>;
