// The words of a picture: title, alt text and tags. When the picture is changed elsewhere meanwhile, what was not
// touched here follows it and what was typed stays, to be checked and saved again.
import { useEffect, useState, type FormEvent } from 'react';

import type { CoreClient } from '../../api/core';
import type { MediaEdit, MediaItem } from '../../api/media-types';
import { AltFields } from './AltFields';
import { ChangeProblem } from './ChangeProblem';
import { TagField } from './TagField';
import { altEdit, altProblem, altRows } from './alt-rows';
import { useChange } from './use-change';
import { failureOf } from './use-media';

import { FieldError, TextField } from '@/components/fields';
import { Button } from '@/components/ui/button';
import { textButtonClass } from '@/lib/classes';

const TITLE_MAX = 2000;

const isSameTags = (a: readonly string[], b: readonly string[]): boolean =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/** What was typed, and the picture it was typed on. */
function useDraft(shown: MediaItem) {
  const [item, setItem] = useState(shown);
  const [title, setTitle] = useState(shown.title);
  const [rows, setRows] = useState(() => altRows(shown.alt));
  const [isDecoration, setIsDecoration] = useState(shown.alt === '');
  const [tags, setTags] = useState(shown.tags);
  const alt = altEdit(item.alt, rows, isDecoration);
  const edit: MediaEdit = {
    ...(title.trim() === item.title ? {} : { title: title.trim() }),
    ...(alt === undefined ? {} : { alt }),
    ...(isSameTags(tags, item.tags) ? {} : { tags }),
  };

  function follow(newest: MediaItem) {
    if (edit.title === undefined) setTitle(newest.title);
    if (edit.tags === undefined) setTags(newest.tags);
    if (edit.alt === undefined) {
      setRows(altRows(newest.alt));
      setIsDecoration(newest.alt === '');
    }
    setItem(newest);
  }
  const fields = { title, setTitle, rows, setRows, isDecoration, setIsDecoration, tags, setTags };
  return { item, edit, follow, ...fields };
}

interface ItemFormProps {
  core: CoreClient;
  site: string;
  item: MediaItem;
  onSaved: (item: MediaItem | null) => void;
  /** Told whether something typed here is not saved. */
  onDraft: (isOpen: boolean) => void;
}

export function ItemForm({ core, site, item: shown, onSaved, onDraft }: ItemFormProps) {
  const draft = useDraft(shown);
  const { item, edit, follow, title, tags } = draft;
  const [isSaved, setIsSaved] = useState(false);
  const [readProblem, setReadProblem] = useState<string | null>(null);
  const changing = useChange(core, site, (saved) => {
    setIsSaved(true);
    onSaved(saved);
  });
  const altWrong = draft.isDecoration ? null : altProblem(draft.rows);
  const isEmptyTitle = title.trim() === '';
  const isChanged = Object.keys(edit).length > 0;
  const canSave = isChanged && altWrong === null && !isEmptyTitle && !changing.isRunning;

  // Another change of the picture (a new version, a rename, this form's own save) brings a newer one.
  useEffect(() => {
    if (shown.rev !== item.rev) follow(shown);
  }, [shown]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    onDraft(isChanged);
  }, [onDraft, isChanged]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSave) return;
    setIsSaved(false);
    void changing.run(item, (change) => core.editMedia(change, edit));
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
  const isOutdated = changing.problem?.kind === 'refused' && changing.problem.code === 'CATALOG_ITEM_CHANGED';

  return (
    <form className="grid gap-4" onSubmit={submit} noValidate aria-label="Description" data-testid="media-item-form">
      <TextField
        label="Title"
        name="title"
        value={title}
        maxLength={TITLE_MAX}
        error={isEmptyTitle ? 'Enter a title.' : undefined}
        onChange={draft.setTitle}
      />
      <AltFields {...draft} />
      {altWrong ? <FieldError>{altWrong}</FieldError> : null}
      <TagField tags={tags} setTags={draft.setTags} />
      <ChangeProblem changing={changing}>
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
