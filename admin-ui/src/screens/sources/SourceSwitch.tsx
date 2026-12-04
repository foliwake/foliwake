// «Pause source» / «Resume source» in a source's drawer, and «Pause this source» where a failing source blocks
// the previews (core sources.disable / sources.enable, site admins; a paused source is `"enabled": false`).
// A paused source is not fetched and «Update preview» skips it; its pages stay in the preview from its kept
// copy and stay live until someone unpublishes them. Asks first, then reloads the configuration.
import { useMemo, useState } from 'react';

import { CoreClient } from '../../api/core';
import type { SiteView, SourceView } from '../../api/types';
import { useApp } from '../../app-context';
import { blocksPreviews } from './source-failure';

import { Modal } from '@/components/modal';
import { Note } from '@/components/note';
import { buttonVariants } from '@/components/ui/button';

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : 'The source could not be changed.';

function ConfirmText({ source }: { source: SourceView }) {
  if (!source.enabled)
    return (
      <p>
        <strong>{source.displayName}</strong> is fetched again from its next update on, starting from its kept copy.
        «Update preview» includes it again.
      </p>
    );
  return (
    <>
      <p>
        <strong>{source.displayName}</strong> is no longer fetched: «Update preview» skips it and its errors no longer
        block the site.
      </p>
      <p>
        Its pages stay in the preview from its kept copy and stay live until someone unpublishes them. Its page paths
        stay reserved for it. You can resume it at any time.
      </p>
    </>
  );
}

function StateText({ source }: { source: SourceView }) {
  if (source.enabled) return <p>Fetched by «Update preview» and by its own update.</p>;
  return (
    <p data-testid={`source-disabled-${source.id}`}>
      <strong>Paused.</strong> Not fetched; its pages come from its kept copy, and live pages stay as they are.
    </p>
  );
}

/** Asking, applying and the error of one pause or resume. */
function useSwitch(site: SiteView, source: SourceView) {
  // The whole configuration is read again: the switch moved its revision, which the next form save expects.
  const { api, reloadAll } = useApp();
  const core = useMemo(() => new CoreClient(api), [api]);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      await core.setSourceEnabled(site.id, source.id, !source.enabled);
      setAsking(false);
      await reloadAll();
    } catch (e) {
      setError(errorText(e));
      setAsking(false);
    } finally {
      setBusy(false);
    }
  };
  return { asking, setAsking, busy, error, apply };
}

type Switch = ReturnType<typeof useSwitch>;

function SwitchDialog({ source, run, verb }: { source: SourceView; run: Switch; verb: string }) {
  if (!run.asking) return null;
  return (
    <Modal
      title={`${verb} ${source.displayName}?`}
      onClose={() => run.setAsking(false)}
      testId="source-switch-dialog"
      footer={
        <>
          <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={() => run.setAsking(false)}>
            Cancel
          </button>
          <button type="button" className={buttonVariants({})} disabled={run.busy} onClick={() => void run.apply()}>
            {verb} source
          </button>
        </>
      }
    >
      <ConfirmText source={source} />
    </Modal>
  );
}

const verbOf = (source: SourceView) => (source.enabled ? 'Pause' : 'Resume');

/** The switch of one source, with its confirmation. Working folders have no kept copy: not shown for them. */
export function SourceSwitch({ site, source }: { site: SiteView; source: SourceView }) {
  const run = useSwitch(site, source);
  if (source.mode === 'working-folder' && source.enabled) return null;
  const verb = verbOf(source);
  return (
    <section className="grid min-w-0 gap-3 border-t pt-4" aria-labelledby={`drawer-switch-${source.id}`}>
      <h3 id={`drawer-switch-${source.id}`}>Fetching</h3>
      <StateText source={source} />
      <div>
        <button
          type="button"
          className={buttonVariants({ variant: 'outline' })}
          disabled={run.busy}
          data-testid={`source-switch-${source.id}`}
          onClick={() => run.setAsking(true)}
        >
          {verb} source…
        </button>
      </div>
      {run.error ? (
        <Note title={`${verb} source`} warning>
          {run.error}
        </Note>
      ) : null}
      <SwitchDialog source={source} run={run} verb={verb} />
    </section>
  );
}

/**
 * «Pause this source» under a source that has never been fetched successfully: until it is, no preview of
 * the site can be prepared. Nothing is shown for any other source.
 */
export function PauseOffer({ site, source }: { site: SiteView; source: SourceView }) {
  const run = useSwitch(site, source);
  if (!blocksPreviews(source)) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs" data-testid={`pause-offer-${source.id}`}>
      <span>Until it is fetched, no preview of this site can be prepared.</span>
      <button
        type="button"
        className={buttonVariants({ variant: 'outline', size: 'sm' })}
        disabled={run.busy}
        onClick={() => run.setAsking(true)}
      >
        Pause this source<span className="sr-only"> {source.displayName}</span>
      </button>
      {run.error ? <span className="text-destructive">{run.error}</span> : null}
      <SwitchDialog source={source} run={run} verb="Pause" />
    </div>
  );
}
