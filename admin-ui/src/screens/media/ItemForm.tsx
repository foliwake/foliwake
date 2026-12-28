// The words of a picture: title, alt text and tags. When the picture is changed elsewhere meanwhile, what each person
// touched is put together, and what both changed is shown to be decided before anything is saved.
import { useEffect, useRef, useState, type FormEvent } from 'react';

import type { CoreClient } from '../../api/core';
import type { MediaEdit, MediaItem } from '../../api/media-types';
import { useHold } from '../../shell/leave-guard';
import { AltFields } from './AltFields';
import { ChangeProblem } from './ChangeProblem';
import { TagField } from './TagField';
import { WordConflicts } from './WordConflicts';
import { altProblem } from './alt-rows';
import { isPicture } from './file-kind';
import { useChange } from './use-change';
import { failureOf } from './use-answer';
import { useWords } from './use-words';

import { FieldError, TextField } from '@/components/fields';
import { Note } from '@/components/note';
import { Button } from '@/components/ui/button';
import { textButtonClass } from '@/lib/classes';

const TITLE_MAX = 2000;
const UNSAVED = 'The title, alt text or tags you changed are not saved.';

interface ItemFormProps {
  core: CoreClient;
  site: string;
  item: MediaItem;
  onSaved: (item: MediaItem | null) => void;
  onHolds: (holds: FormHolds) => void;
  /** Leaves the typed words, on purpose. */
  onDiscard: () => void;
}

/** What a form has that is not saved: words typed, or words sent whose outcome is not known; null: nothing. */
export type FormHolds = 'typed' | 'sent' | null;

export function ItemForm({ core, site, item: shown, onSaved, onHolds, onDiscard }: ItemFormProps) {
  const { item, draft, edit, conflicts, type, confirm, follow, decide } = useWords(shown);
  const sent = useRef<MediaEdit>({});
  const [isSaved, setIsSaved] = useState(false);
  const [readProblem, setReadProblem] = useState<string | null>(null);
  const changing = useChange(core, site, (saved) => {
    setIsSaved(true);
    confirm(sent.current);
    onSaved(saved);
  });
  const altWrong = draft.isDecoration ? null : altProblem(draft.rows);
  const isEmptyTitle = draft.title.trim() === '';
  const isChanged = Object.keys(edit).length > 0;
  const isReady = conflicts.length === 0 && altWrong === null && !isEmptyTitle;
  const canSave = isChanged && isReady && !changing.isOpen && shown.state === 'active';
  // Words that are on their way have a hold of their own (use-change.ts).
  const isAsSent = JSON.stringify(edit) === JSON.stringify(sent.current);
  useHold(isChanged && !(changing.isOpen && isAsSent) ? UNSAVED : null);

  const holds: FormHolds = changing.isOpen ? 'sent' : isChanged ? 'typed' : null;
  useEffect(() => {
    onHolds(holds);
    return () => onHolds(null);
  }, [onHolds, holds]);
  const isTrashed = shown.state === 'trashed';

  // Another change of the picture (a new version, a rename, this form's own save) brings a newer one.
  useEffect(() => {
    follow(shown);
  }, [shown]); // eslint-disable-line react-hooks/exhaustive-deps

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSave) return;
    setIsSaved(false);
    sent.current = edit;
    changing.start('edit', { item: `~${item.id}`, rev: item.rev, ...edit });
  }
  async function readNewest() {
    setReadProblem(null);
    try {
      follow(await core.mediaItem(site, `~${item.id}`));
      changing.clear();
    } catch (error) {
      setReadProblem(failureOf(error).message);
    }
  }
  const { state } = changing;
  const isOutdated = state.kind === 'refused' && state.code === 'CATALOG_ITEM_CHANGED';

  return (
    <form className="grid gap-4" onSubmit={submit} noValidate aria-label="Description" data-testid="media-item-form">
      {isTrashed && holds === 'typed' ? (
        <Note title="Your words are not saved." warning>
          The picture is in the trash now. Restore it to save them, or{' '}
          <button type="button" className={textButtonClass} onClick={onDiscard}>
            discard them
          </button>
          .
        </Note>
      ) : null}
      <TextField
        label="Title"
        name="title"
        value={draft.title}
        maxLength={TITLE_MAX}
        error={isEmptyTitle ? 'Enter a title.' : undefined}
        onChange={(title) => type({ title })}
      />
      {isPicture(item) ? (
        <AltFields
          rows={draft.rows}
          setRows={(rows) => type({ rows })}
          isDecoration={draft.isDecoration}
          setIsDecoration={(isDecoration) => type({ isDecoration })}
        />
      ) : null}
      {altWrong ? <FieldError>{altWrong}</FieldError> : null}
      <TagField tags={draft.tags} setTags={(tags) => type({ tags })} />
      <WordConflicts conflicts={conflicts} onDecide={decide} />
      <ChangeProblem changing={changing} isAsSent={isAsSent}>
        {isOutdated ? (
          <button type="button" className={textButtonClass} onClick={() => void readNewest()}>
            Read the newest and keep what I typed
          </button>
        ) : null}
      </ChangeProblem>
      {readProblem ? <FieldError>{`The newest could not be read: ${readProblem}`}</FieldError> : null}
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={!canSave}>
          {changing.isRunning ? 'Saving…' : 'Save description'}
        </Button>
        <span role="status" className="text-success text-sm">
          {isSaved && !isChanged ? 'Saved' : ''}
        </span>
      </div>
    </form>
  );
}
