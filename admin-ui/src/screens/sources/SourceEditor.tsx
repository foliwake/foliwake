// The settings form of a content source (new or existing) and its owned-paths field.
import { SaveRow } from '../../components/save';
import { PluginFields, PluginPicker } from './PluginPicker';
import { useSourceEditor, type SourceEditorProps } from './useSourceEditor';

import { TextField } from '@/components/fields';
import { buttonVariants } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';

/**
 * The settings form (unchanged save semantics: the full entry is validated and PUT with the loaded
 * revision). After the write the drawer closes (`onWritten`); `onSaved` runs once the saved
 * configuration is loaded.
 */
export function SourceEditor(props: SourceEditorProps) {
  const { view, onCancel } = props;
  const { app, draft, setDraft, errors, outcome, busy, plugin, base, isNew, choosePlugin, submit, other } =
    useSourceEditor(props);

  return (
    <form
      className="mt-4 grid gap-4 border-t pt-4"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={isNew ? 'New content source' : `Settings of ${view?.displayName}`}
    >
      {isNew ? <PluginPicker name="plugin" selected={draft.plugin} onChoose={choosePlugin} /> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          label="Source ID"
          name={`${base}.id`}
          value={draft.id}
          onChange={(id) => setDraft((d) => ({ ...d, id: id.trim() }))}
          mono
          required
          readOnly={!isNew}
          readOnlyReason={
            !isNew
              ? 'Stable ID. Renaming a source is a CLI step and is refused for a bound source; change the display name instead.'
              : undefined
          }
          help="Lowercase letters, digits and hyphens, starting with a letter, e.g. help."
          error={errors[`${base}.id`]}
        />
        <TextField
          label="Display name"
          name={`${base}.displayName`}
          value={draft.displayName}
          onChange={(displayName) => setDraft((d) => ({ ...d, displayName }))}
          help="Shown to operators only."
          error={errors[`${base}.displayName`]}
        />
      </div>
      <OwnsField
        value={draft.owns}
        name={`${base}.owns`}
        error={errors[`${base}.owns`]}
        onChange={(owns) => setDraft((d) => ({ ...d, owns }))}
      />
      <div className="flex items-start gap-2.5">
        <Checkbox
          id={`${base}-enabled`}
          className="mt-0.5"
          checked={draft.enabled}
          disabled={!plugin}
          onChange={(e) => setDraft((d) => ({ ...d, enabled: e.target.checked }))}
        />
        <div>
          <label className="text-sm font-medium" htmlFor={`${base}-enabled`}>
            Include this source in updates
          </label>
          <small className="text-muted-foreground block text-xs">
            A disabled source keeps its published pages and ownership; it is not synced.
          </small>
        </div>
      </div>
      {plugin ? (
        <PluginFields
          plugin={plugin}
          base={base}
          settings={draft.settings}
          credentials={draft.credentials}
          errors={errors}
          view={view}
          onSettings={(settings) => setDraft((d) => ({ ...d, settings }))}
          onCredential={(name, env) => setDraft((d) => ({ ...d, credentials: { ...d.credentials, [name]: env } }))}
        />
      ) : (
        <p className="text-muted-foreground">No installed, compatible plugin selected.</p>
      )}
      {view?.operator ? (
        <p className="text-muted-foreground">
          Operator settings of this source are not part of this form and are kept unchanged.
        </p>
      ) : null}
      <SaveRow
        outcome={outcome}
        busy={busy}
        otherProblems={other}
        onReload={() => void app.reloadAll()}
        label={isNew ? 'Save source' : 'Save source settings'}
        scope="Saving changes configuration only — it does not check, sync, preview or publish. Earlier check results of this source become stale."
      />
      <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

/** `owns`: one entry per line (Q2: a list). */
export function OwnsField({
  value,
  name,
  error,
  onChange,
}: {
  value: string;
  name: string;
  error: string | undefined;
  onChange: (value: string) => void;
}) {
  const id = `field-${name.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  return (
    <div className="grid gap-1.5" data-slot="field" data-invalid={error ? true : undefined}>
      <label className="text-sm font-medium" htmlFor={id}>
        Owned URL paths
        <span className="text-destructive" aria-hidden="true">
          {' '}
          *
        </span>
      </label>
      <textarea
        id={id}
        name={name}
        className={cn(
          'border-input focus-visible:border-ring focus-visible:ring-ring/50 aria-invalid:border-destructive bg-card',
          'min-h-20 w-full rounded-md border px-3 py-2 font-mono text-xs shadow-xs outline-none focus-visible:ring-[3px]',
        )}
        spellCheck={false}
        rows={3}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={`${id}-help${error ? ` ${id}-error` : ''}`}
      />
      <small className="text-muted-foreground block text-xs" id={`${id}-help`}>
        One per line. <code>/help</code> covers /help and /help/… (not /helpful); <code>=/about</code> is exactly that
        page; <code>/</code> is the whole site. Paths of different sources must not overlap.
      </small>
      {error ? (
        <small className="text-destructive block text-xs font-medium" data-slot="field-error" id={`${id}-error`}>
          {error}
        </small>
      ) : null}
    </div>
  );
}
