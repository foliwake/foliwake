// Naming, renaming and removing the name of a published version. A name conflict (someone else changed
// it meanwhile) is reported with the current name, never overwritten silently.
import { type Dispatch, type FormEvent, type SetStateAction, useState } from 'react';

import { ApiError } from '../../api/client';
import type { NamedVersion, SiteView } from '../../api/types';
import { useApp } from '../../app-context';
import { NAME_MAX, formatWhen, nameProblem } from './format';
import type { Editing, Names, View } from './useVersions';

import { FieldHelp, FieldLabel } from '@/components/fields';
import { Modal } from '@/components/modal';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/**
 * The server's current name after a 409 NAME_CONFLICT: the conflict's own payload
 * first, else the reloaded names (the list is refreshed either way). `known` false:
 * neither was available, so nothing may be claimed about the name.
 */
async function conflictState(
  release: string,
  error: ApiError,
  reload: () => Promise<NamedVersion[] | null>,
): Promise<{ known: boolean; current: NamedVersion | null }> {
  const fresh = await reload();
  if (error.currentName !== undefined) return { known: true, current: error.currentName };
  if (fresh) return { known: true, current: fresh.find((v) => v.release === release) ?? null };
  return { known: false, current: null };
}

const CONFLICT_UNKNOWN =
  'Someone changed this name meanwhile, and its current state could not be loaded. Close this dialog and reload the page before trying again.';

export function NameDialog({
  site,
  release,
  liveFrom,
  current,
  maxLength,
  reload,
  onClose,
  onSaved,
}: {
  site: SiteView;
  release: string;
  liveFrom: string;
  current: NamedVersion | null;
  maxLength: number;
  reload: () => Promise<NamedVersion[] | null>;
  onClose: () => void;
  onSaved: (version: NamedVersion) => void;
}) {
  const { api } = useApp();
  // The release ID is captured when the dialog opens: a newer publication cannot redirect the name.
  const [value, setValue] = useState(current?.name ?? '');
  const [expected, setExpected] = useState<string | null>(current?.revision ?? null);
  const [problem, setProblem] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const local = nameProblem(value, maxLength);
    setProblem(local);
    if (local) return;
    setSaving(true);
    try {
      const { version } = await api.historyName(site.id, release, value, expected);
      onSaved(version);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'NAME_CONFLICT') {
        const fresh = await conflictState(release, e, reload);
        if (!fresh.known) setConflict(CONFLICT_UNKNOWN);
        else {
          setConflict(
            fresh.current
              ? `Someone changed this name meanwhile; it is now “${fresh.current.name}”. Saving again replaces it.`
              : 'Someone removed this name meanwhile. Saving again names the version.',
          );
          setExpected(fresh.current?.revision ?? null);
        }
      } else if (e instanceof ApiError && e.fields.name) setProblem(e.fields.name);
      else setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title={current ? 'Rename this version' : 'Name this version'}
      onClose={onClose}
      initialFocus="#version-name"
      testId="name-dialog"
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="version-name-form" disabled={saving}>
            {saving ? 'Saving…' : 'Save name'}
          </Button>
        </>
      }
    >
      <div className="bg-muted/50 grid gap-1 rounded-md p-3 wrap-anywhere [&_p]:text-muted-foreground [&_p]:text-xs">
        <strong>Published {formatWhen(liveFrom)}</strong>
        {current ? <p>Current name: {current.name}</p> : null}
      </div>
      <form id="version-name-form" className="grid gap-3" onSubmit={(e) => void submit(e)} noValidate>
        <div className="grid gap-1.5" data-slot="field" data-invalid={problem ? true : undefined}>
          <FieldLabel htmlFor="version-name">Version name</FieldLabel>
          <Input
            id="version-name"
            name="version-name"
            value={value}
            autoComplete="off"
            placeholder="For example, Before the redesign"
            aria-invalid={problem ? true : undefined}
            aria-describedby="version-name-help version-name-error"
            onChange={(e) => {
              setValue(e.target.value);
              setProblem(null);
            }}
          />
          <FieldHelp id="version-name-help">
            Up to {maxLength} characters. Several versions may share a name; they are told apart by their publication
            time.
          </FieldHelp>
          <span
            className="text-destructive text-xs font-medium"
            data-slot="field-error"
            id="version-name-error"
            role="alert"
          >
            {problem ?? ''}
          </span>
        </div>
        {conflict ? (
          <div className="bg-warning-surface rounded-lg p-3 text-sm" role="alert" data-testid="name-conflict">
            {conflict}
          </div>
        ) : null}
        <p className="text-muted-foreground text-xs">
          This names the complete website as published at that time. It does not publish, copy or keep any content, and
          it never moves to a newer publication.
        </p>
      </form>
    </Modal>
  );
}

export function RemoveNameDialog({
  site,
  version,
  reload,
  onClose,
  onRemoved,
}: {
  site: SiteView;
  version: NamedVersion;
  reload: () => Promise<NamedVersion[] | null>;
  onClose: () => void;
  onRemoved: (version: NamedVersion) => void;
}) {
  const { api } = useApp();
  const [expected, setExpected] = useState(version.revision);
  const [problem, setProblem] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function remove() {
    setBusy(true);
    setProblem(null);
    try {
      await api.historyRemoveName(site.id, version.release, expected);
      onRemoved(version);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'NAME_CONFLICT') {
        const fresh = await conflictState(version.release, e, reload);
        if (!fresh.known) setProblem(CONFLICT_UNKNOWN);
        else if (fresh.current) {
          setExpected(fresh.current.revision);
          setProblem(`Someone renamed it meanwhile to “${fresh.current.name}”. Remove that name?`);
        } else {
          setGone(true);
          setProblem('This name was already removed by someone else.');
        }
      } else setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Remove this name?"
      onClose={onClose}
      testId="remove-name-dialog"
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            {gone ? 'Close' : 'Cancel'}
          </Button>
          {gone ? null : (
            <Button type="button" disabled={busy} onClick={() => void remove()}>
              {busy ? 'Removing…' : 'Remove name'}
            </Button>
          )}
        </>
      }
    >
      <p className="font-semibold wrap-anywhere">“{version.name}”</p>
      <p>
        The version published {formatWhen(version.liveFrom)} stays in All publications and can still be browsed. Only
        its name is removed.
      </p>
      {problem ? (
        <div className="bg-warning-surface rounded-lg p-3 text-sm" role="alert" data-testid="remove-conflict">
          {problem}
        </div>
      ) : null}
    </Modal>
  );
}

/** The open name dialog of History, and what a saved or removed name changes on the screen. */
export function NameDialogs({
  site,
  editing,
  names,
  loadNames,
  setEditing,
  setNotice,
  setChosenView,
  select,
}: {
  site: SiteView;
  editing: Editing | null;
  names: Names;
  loadNames: (cursor: string | null) => Promise<NamedVersion[] | null>;
  setEditing: (editing: Editing | null) => void;
  setNotice: (notice: string | null) => void;
  setChosenView: Dispatch<SetStateAction<View | null>>;
  select: (release: string) => void;
}) {
  return (
    <>
      {editing?.kind === 'name' ? (
        <NameDialog
          site={site}
          release={editing.release}
          liveFrom={editing.liveFrom}
          current={editing.current}
          maxLength={names.state === 'done' ? names.maxNameLength : NAME_MAX}
          reload={() => loadNames(null)}
          onClose={() => setEditing(null)}
          onSaved={(version) => {
            setEditing(null);
            setNotice(
              `“${version.name}” now names the version published ${formatWhen(version.liveFrom)}. Nothing was published or copied.`,
            );
            setChosenView('named');
            void loadNames(null);
            select(version.release);
          }}
        />
      ) : null}
      {editing?.kind === 'remove' ? (
        <RemoveNameDialog
          site={site}
          version={editing.version}
          reload={() => loadNames(null)}
          onClose={() => setEditing(null)}
          onRemoved={(version) => {
            setEditing(null);
            setNotice(
              `Removed the name “${version.name}”. The version is still in All publications and can still be browsed.`,
            );
            void loadNames(null);
          }}
        />
      ) : null}
    </>
  );
}
