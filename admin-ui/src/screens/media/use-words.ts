// The words a person types on a picture: the draft, the version it was typed on, and what another person changed
// differently meanwhile (merge-words.ts).
import { useState } from 'react';

import type { MediaEdit, MediaItem } from '../../api/media-types';
import { type DraftWords, type WordConflict, draftOf, editOf, mergeAgain, takeTheirs } from './merge-words';

interface Words {
  /** The picture the draft is typed on. */
  item: MediaItem;
  draft: DraftWords;
  conflicts: WordConflict[];
}

export function useWords(shown: MediaItem) {
  const [words, setWords] = useState<Words>(() => ({ item: shown, draft: draftOf(shown), conflicts: [] }));
  return {
    ...words,
    edit: editOf(words.item, words.draft),
    type: (change: Partial<DraftWords>) => setWords((now) => ({ ...now, draft: { ...now.draft, ...change } })),
    /** This form's own change is saved: its words are the ones the draft goes on from, not another person's. */
    confirm: (saved: MediaEdit) => setWords((now) => ({ ...now, item: { ...now.item, ...saved } })),
    /** Puts the draft on top of a newer picture. A conflict that waits for its answer is judged again there. */
    follow: (newest: MediaItem) =>
      setWords((now) =>
        newest.rev <= now.item.rev ? now : { item: newest, ...mergeAgain(now.item, now.draft, now.conflicts, newest) },
      ),
    decide: (conflict: WordConflict, whose: 'mine' | 'theirs') =>
      setWords((now) => ({
        ...now,
        draft: whose === 'mine' ? now.draft : takeTheirs(now.draft, conflict, now.item),
        conflicts: now.conflicts.filter((each) => each !== conflict),
      })),
  };
}
