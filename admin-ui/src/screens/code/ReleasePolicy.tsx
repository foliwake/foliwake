// Code › Release policy: what a push to main does (site setting `codeRelease`, src/sites/config.ts), as
// two radio cards. Saved like the other site forms (useSiteForm); Save appears once the choice differs.
// Choosing automatic removes `codeRelease` from the entry: the default, as for existing sites.
import type { RawSiteConfig, SiteView } from '../../api/types';
import { ExternalChangeNotice, SaveRow } from '../../components/save';
import { InlineSaved } from '../../components/inline-saved';
import { useSiteForm } from '../useSiteForm';

import { optionCardClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

type Mode = 'auto' | 'manual';

/** The policy card; it takes the focus from "Release policy" in a held release's line. */
const policyClass = cn(
  'bg-card mb-6 grid gap-4 rounded-xl border p-5',
  'focus-visible:ring-ring/50 outline-none focus-visible:ring-[3px]',
);

const CHOICES: { mode: Mode; title: string; line: string }[] = [
  { mode: 'auto', title: 'Releases automatically', line: 'When every page builds without problems.' },
  { mode: 'manual', title: 'Waits for Release', line: 'You check the preview, then release it.' },
];

function withMode(raw: RawSiteConfig, mode: Mode): RawSiteConfig {
  const { codeRelease: _dropped, ...rest } = raw;
  return mode === 'manual' ? { ...rest, codeRelease: 'manual' } : rest;
}

const modeOf = (raw: RawSiteConfig): Mode => (raw.codeRelease === 'manual' ? 'manual' : 'auto');

export function ReleasePolicy({ site }: { site: SiteView }) {
  const form = useSiteForm(
    site,
    'Code release',
    (p) => p === 'codeRelease',
    () => ({}),
  );
  const mode = modeOf(form.draft);
  const changed = mode !== modeOf(site.raw);
  const branch = site.raw.code.defaultBranch || 'main';
  const choose = (next: Mode) => form.setDraft((d) => withMode(d, next));
  return (
    <section aria-labelledby="release-policy-title" id="release-policy" tabIndex={-1} className={policyClass}>
      <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="release-policy-title">Release policy</h2>
        <p className="text-muted-foreground">What happens after a push to {branch}.</p>
      </header>
      <form
        className="grid gap-3"
        onSubmit={(e) => void form.submit(e)}
        noValidate
        aria-label="Release policy"
        data-testid="code-release"
      >
        {form.externalChange && form.outcome?.kind !== 'conflict' ? (
          <ExternalChangeNotice onReread={form.reload} />
        ) : null}
        <fieldset className="grid gap-3 md:grid-cols-2">
          <legend className="sr-only">After a push to {branch}</legend>
          {CHOICES.map((choice) => (
            <label key={choice.mode} className={optionCardClass}>
              <input
                type="radio"
                className="accent-primary mt-1 size-4"
                name="code-release"
                value={choice.mode}
                checked={mode === choice.mode}
                onChange={() => choose(choice.mode)}
              />
              <span className="grid gap-0.5">
                <strong className="text-sm font-semibold">{choice.title}</strong>
                <span className="text-muted-foreground">{choice.line}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {changed || form.outcome ? (
          <SaveRow
            outcome={form.outcome}
            busy={form.busy}
            onReload={form.reload}
            otherProblems={form.otherProblems}
            label="Save release policy"
            compact
          />
        ) : (
          <InlineSaved siteId={site.id} what="Code release" />
        )}
      </form>
    </section>
  );
}
