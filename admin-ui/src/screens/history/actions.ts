// What the History screen does on request: check a version's files, open it read-only, find the version
// live at a time, switch the view.
import type { Dispatch, FormEvent, SetStateAction } from 'react';

import type { HistoryAt, HistoryAvailability, HistoryEntry, NamedVersion, SiteView } from '../../api/types';
import type { AppState } from '../../app-context';
import { ZONE } from './format';
import type { View } from './useVersions';

type Set<T> = Dispatch<SetStateAction<T>>;

interface ActionDeps {
  api: AppState['api'];
  site: SiteView;
  setChecks: Set<Record<string, HistoryAvailability | 'checking' | { error: string }>>;
  setOpening: Set<boolean>;
  setError: Set<string | null>;
  setAt: Set<HistoryAt | null>;
  when: string;
  entries: HistoryEntry[];
  setChosenView: Set<View | null>;
  select: (release: string) => void;
  setNotice: Set<string | null>;
  namedVersions: NamedVersion[];
}

export function versionActions({
  api,
  site,
  setChecks,
  setOpening,
  setError,
  setAt,
  when,
  entries,
  setChosenView,
  select,
  setNotice,
  namedVersions,
}: ActionDeps) {
  async function check(release: string) {
    setChecks((c) => ({ ...c, [release]: 'checking' }));
    try {
      const result = await api.historyCheck(site.id, release);
      setChecks((c) => ({ ...c, [release]: result }));
    } catch (e) {
      setChecks((c) => ({ ...c, [release]: { error: e instanceof Error ? e.message : String(e) } }));
    }
  }

  async function browse(release: string, path: string | null) {
    setOpening(true);
    setError(null);
    try {
      const { url } = await api.historyOpenAt(site.id, release, ZONE, path);
      window.location.assign(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setOpening(false);
    }
  }

  async function findAt(event: FormEvent) {
    event.preventDefault();
    setAt(null);
    const date = new Date(when); // datetime-local: interpreted in the browser's zone
    if (!when || Number.isNaN(date.getTime())) {
      setError('Choose a date and time.');
      return;
    }
    try {
      const result = await api.historyAt(site.id, date.toISOString());
      setAt(result);
      if (result.entry && entries.some((e) => e.release === result.entry!.release)) {
        setChosenView('all');
        select(result.entry.release);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function chooseView(next: View) {
    setChosenView(next);
    setNotice(null);
    const first = next === 'named' ? namedVersions[0]?.release : entries[0]?.release;
    if (first) select(first);
  }

  return { check, browse, findAt, chooseView };
}
