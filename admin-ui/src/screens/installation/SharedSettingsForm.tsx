// Installation › Sites › Shared by all sites: the listeners and the cache address every site of this
// file uses (moved here from the site's Addresses tab). Saved for the whole file (saveShared).
import { useState, type FormEvent } from 'react';

import { useApp, type SaveOutcome, splitFieldErrors } from '../../app-context';
import { SavedBanner, SaveRow } from '../../components/save';
import type { FieldErrors } from '../../forms/schema';
import { urlError } from '../../validation';

import { TextField } from '@/components/fields';

export function SharedSettingsForm() {
  const app = useApp();
  const { project } = app;
  const [livePort, setLivePort] = useState(String(project.listeners.livePort ?? 8080));
  const [previewPort, setPreviewPort] = useState(String(project.listeners.previewPort ?? 8081));
  const [cacheUrl, setCacheUrl] = useState(project.cacheUrl);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const [busy, setBusy] = useState(false);
  const notice = app.saved['*shared'];

  const port = (text: string, label: string) => {
    const n = Number(text);
    return Number.isInteger(n) && n >= 1 && n <= 65535
      ? undefined
      : `${label} must be a port number between 1 and 65535.`;
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setOutcome(null);
    const client: FieldErrors = {};
    const a = port(livePort, 'Live origin port');
    if (a) client['listeners.livePort'] = a;
    const b = port(previewPort, 'Preview origin port');
    if (b) client['listeners.previewPort'] = b;
    if (!a && !b && livePort === previewPort)
      client['listeners.previewPort'] = 'Live and preview listeners need different ports.';
    const c = urlError(cacheUrl, 'Cache address');
    if (c) client['cache.url'] = c;
    setErrors(client);
    if (Object.keys(client).length > 0) {
      setOutcome({ kind: 'invalid', fields: client, problems: [] });
      return;
    }
    setBusy(true);
    const result = await app.saveShared({
      listeners: { livePort: Number(livePort), previewPort: Number(previewPort) },
      cache: { url: cacheUrl },
    });
    setBusy(false);
    if (result.kind === 'invalid') setErrors(result.fields);
    if (result.kind !== 'saved') setOutcome(result);
  };
  const { other } = splitFieldErrors(errors, '', (p) => p.startsWith('listeners.') || p === 'cache.url');

  return (
    <form className="grid gap-4" onSubmit={(e) => void submit(e)} noValidate aria-label="Shared services">
      <h3>Ports and cache</h3>
      <p className="text-muted-foreground" data-testid="shared-affects">
        Used by every site: <strong>{project.sites.map((s) => s.id).join(', ') || 'none yet'}</strong>.
      </p>
      {notice ? <SavedBanner notice={notice} onDismiss={() => app.dismissSaved('*shared')} /> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          label="Live origin port"
          name="listeners.livePort"
          type="number"
          value={livePort}
          onChange={setLivePort}
          min={1}
          max={65535}
          error={errors['listeners.livePort']}
        />
        <TextField
          label="Preview origin port"
          name="listeners.previewPort"
          type="number"
          value={previewPort}
          onChange={setPreviewPort}
          min={1}
          max={65535}
          error={errors['listeners.previewPort']}
        />
      </div>
      <TextField
        label="Cache address"
        name="cache.url"
        value={cacheUrl}
        onChange={setCacheUrl}
        mono
        error={errors['cache.url']}
        help="The local cache (Varnish) in front of the live origin. After a change, regenerate its configuration."
      />
      <SaveRow
        outcome={outcome}
        busy={busy}
        onReload={() => void app.reloadAll()}
        otherProblems={other}
        label="Save shared settings"
        scope="Changes every site’s listeners. Running services keep their settings until restarted."
        disabled={!project.revision}
      />
    </form>
  );
}
