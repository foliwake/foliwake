// The pages a picture stands on, read when its details open and again when it has another version, or when a preview or
// a publication has changed the pages.
import { useMemo } from 'react';

import type { CoreClient } from '../../api/core';
import type { MediaItem, MediaUses } from '../../api/media-types';
import { type Failure, useAnswer } from './use-answer';

export interface Using {
  /** Null while they are looked for, also again. */
  uses: MediaUses | null;
  failure: Failure | null;
  read: () => void;
}

/** `pages`: another number after each change of the site's pages. */
export function useUses(core: CoreClient, site: string, item: MediaItem | null, pages: number): Using {
  const id = item?.id;
  const current = item?.current;
  const question = useMemo(
    () => (id === undefined ? null : () => core.mediaUses(site, `~${id}`)),
    [core, site, id, current, pages], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const { answer: uses, failure, ask: read } = useAnswer(question);
  return { uses, failure, read };
}
