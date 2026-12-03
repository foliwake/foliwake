// Frontend › Code release: how new frontend code from a push to main reaches live (site setting
// `codeRelease`, src/sites/config.ts). Saved like the other site forms (useSiteForm). Choosing
// automatic removes `codeRelease` from the entry: the default, as for existing sites.
import type { RawSiteConfig, SiteView } from '../api/types';
import { ExternalChangeNotice, SaveRow } from '../components/save';
import { useSiteForm } from './useSiteForm';

type Mode = 'auto' | 'manual';

const option = 'has-[:checked]:border-primary has-[:checked]:bg-accent/60 flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors hover:bg-accent/40';

function withMode(raw: RawSiteConfig, mode: Mode): RawSiteConfig {
  const { codeRelease: _dropped, ...rest } = raw;
  return mode === 'manual' ? { ...rest, codeRelease: 'manual' } : rest;
}

export function CodeReleaseForm({ site }: { site: SiteView }) {
  const form = useSiteForm(site, 'Code release', (p) => p === 'codeRelease', () => ({}));
  const { draft, setDraft } = form;
  const mode: Mode = draft.codeRelease === 'manual' ? 'manual' : 'auto';
  const changed = mode !== (site.raw.codeRelease === 'manual' ? 'manual' : 'auto');
  return (
    <form className="grid gap-3" onSubmit={(e) => void form.submit(e)} noValidate aria-label="Code release" data-testid="code-release">
      {form.externalChange && form.outcome?.kind !== 'conflict' ? <ExternalChangeNotice onReread={form.reload} /> : null}
      <fieldset className="grid gap-2">
        <legend className="mb-2 text-sm font-medium">A push to main</legend>
        <label className={option}>
          <input type="radio" className="accent-primary mt-1 size-4" name="code-release" value="auto" checked={mode === 'auto'} onChange={() => setDraft((d) => withMode(d, 'auto'))} />
          <span className="grid gap-0.5">
            <strong className="text-sm font-medium">Releases automatically (default)</strong>
            <small className="text-muted-foreground text-xs">When every page builds without problems; otherwise it waits as the next release.</small>
          </span>
        </label>
        <label className={option}>
          <input type="radio" className="accent-primary mt-1 size-4" name="code-release" value="manual" checked={mode === 'manual'} onChange={() => setDraft((d) => withMode(d, 'manual'))} />
          <span className="grid gap-0.5">
            <strong className="text-sm font-medium">Waits for Release</strong>
            <small className="text-muted-foreground text-xs">You review the preview and press Release.</small>
          </span>
        </label>
      </fieldset>
      {/* Save appears once the choice differs from the saved one (or to show its outcome). */}
      {changed || form.outcome ? <SaveRow outcome={form.outcome} busy={form.busy} onReload={form.reload} otherProblems={form.otherProblems} /> : null}
    </form>
  );
}
