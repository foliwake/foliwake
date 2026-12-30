// State and save of the source settings form (SourceEditor): the draft, its field errors and the outcome.
import { useState, type FormEvent } from 'react';

import { splitFieldErrors, useApp, type SaveOutcome } from '../../app-context';
import { isInstalled, type RawSiteConfig, type RawSourceConfig, type SiteView, type SourceView } from '../../api/types';
import { defaultValue, type FieldErrors } from '../../forms/schema';
import { sourceFieldErrors } from '../../validation';
import { draftFrom, newDraft, toRawSource, type SourceDraft } from './source-draft';

export interface SourceEditorProps {
  site: SiteView;
  view?: SourceView;
  raw?: RawSourceConfig | undefined;
  onCancel: () => void;
  onWritten: () => void;
  onSaved: (sourceId: string) => void;
}

export function useSourceEditor({ site, view, raw, onWritten, onSaved }: SourceEditorProps) {
  const app = useApp();
  const installed = app.plugins.plugins.filter(isInstalled);
  const isNew = !view;
  const [draft, setDraft] = useState<SourceDraft>(() => (view ? draftFrom(view, raw) : newDraft(installed)));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const [busy, setBusy] = useState(false);
  // The settings can be read again under an open form: what it started from says whether this entry changed since.
  const [startedFrom] = useState(() => JSON.stringify(raw ?? null));
  const plugin = installed.find((p) => p.id === draft.plugin);
  const base = `sources.${draft.id || '(new)'}`;

  const choosePlugin = (id: string) => {
    const next = installed.find((p) => p.id === id);
    if (!next) return;
    setDraft((d) => ({
      ...d,
      plugin: id,
      settings: defaultValue(next.configSchema) as Record<string, unknown>,
      credentials: {},
    }));
    setErrors({});
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setOutcome(null);
    if (JSON.stringify(raw ?? null) !== startedFrom) return setOutcome({ kind: 'conflict' });
    const next: RawSiteConfig = structuredClone(site.raw);
    if (!plugin) {
      setOutcome({
        kind: 'invalid',
        code: 'SOURCE_PLUGIN_UNAVAILABLE',
        fields: {},
        problems: ['Choose an installed, compatible plugin.'],
      });
      return;
    }
    const others = (site.raw.sources ?? []).map((s) => s.id).filter((id) => id !== view?.id);
    const entry = toRawSource(raw, draft, plugin);
    const clientErrors = sourceFieldErrors(entry, plugin, others);
    const list = (next.sources ?? []).map((s) => {
      const { operator: _operator, ...rest } = s;
      void _operator;
      return rest as RawSourceConfig;
    });
    const index = list.findIndex((s) => s.id === view?.id);
    if (index >= 0) list[index] = entry;
    else list.push(entry);
    next.sources = list;
    setErrors(clientErrors);
    if (Object.keys(clientErrors).length > 0) {
      setOutcome({ kind: 'invalid', fields: clientErrors, problems: [] });
      return;
    }
    setBusy(true);
    const result = await app.saveSite(
      site.id,
      next,
      isNew ? `Source “${draft.id}”` : `Source “${view?.displayName ?? draft.id}”`,
      undefined,
      onWritten,
    );
    setBusy(false);
    if (result.kind === 'invalid') setErrors(result.fields);
    if (result.kind !== 'saved') setOutcome(result);
    else onSaved(draft.id);
  };

  const known = (path: string) =>
    path.startsWith(`${base}.`) && !/\.(plugin|operator)$/.test(path) && path !== `${base}.settings`;
  const { other } = splitFieldErrors(errors, '', known);
  return { app, draft, setDraft, errors, outcome, busy, plugin, base, isNew, choosePlugin, submit, other };
}
