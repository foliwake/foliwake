// What this person and another one changed differently at once. Nothing is saved over the other one's words before each
// is decided.
import type { WordConflict } from './merge-words';

import { Note } from '@/components/note';
import { Button } from '@/components/ui/button';

interface WordConflictsProps {
  conflicts: readonly WordConflict[];
  onDecide: (conflict: WordConflict, whose: 'mine' | 'theirs') => void;
}

function nameOf({ field, language }: WordConflict): string {
  if (field === 'title') return 'Title';
  return language === '' || language === '*' ? 'Alt text' : `Alt text (${language})`;
}

export function WordConflicts({ conflicts, onDecide }: WordConflictsProps) {
  if (conflicts.length === 0) return null;
  return (
    <div role="alert" data-testid="word-conflicts">
      <Note title="Somebody else changed the same words." warning>
        Choose what stays, then save.
        <ul className="mt-2 grid gap-3">
          {conflicts.map((conflict) => (
            <li key={`${conflict.field}:${conflict.language}`} className="grid gap-1.5">
              <span className="whitespace-pre-line wrap-anywhere">
                <strong>{nameOf(conflict)}</strong>, theirs:{' '}
                {conflict.theirs === null ? <em>removed</em> : `“${conflict.theirs}”`}
              </span>
              <span className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => onDecide(conflict, 'mine')}>
                  Keep mine
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => onDecide(conflict, 'theirs')}>
                  Use theirs
                </Button>
              </span>
            </li>
          ))}
        </ul>
      </Note>
    </div>
  );
}
