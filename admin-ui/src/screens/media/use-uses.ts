// The pages a picture stands on, read when its details open and again when it has another version.
import { useCallback, useEffect, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { MediaItem, MediaUses } from '../../api/media-types';
import { type Failure, failureOf } from './use-media';

export interface Using {
  uses: MediaUses | null;
  failure: Failure | null;
  read: () => void;
}

export function useUses(core: CoreClient, site: string, item: MediaItem | null): Using {
  const [state, setState] = useState<Omit<Using, 'read'>>({ uses: null, failure: null });
  const [turn, setTurn] = useState(0);
  const id = item?.id;
  const current = item?.current;
  useEffect(() => {
    if (id === undefined) return;
    let isCurrent = true;
    core.mediaUses(site, `~${id}`).then(
      (uses) => isCurrent && setState({ uses, failure: null }),
      (error: unknown) => isCurrent && setState({ uses: null, failure: failureOf(error) }),
    );
    return () => void (isCurrent = false);
  }, [core, site, id, current, turn]);
  const read = useCallback(() => setTurn((now) => now + 1), []);
  return { ...state, read };
}
