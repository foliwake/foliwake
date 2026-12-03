// «Disable source» / «Enable source» in a source's drawer (core sources.disable / sources.enable, site
// admins). A disabled source is not synced and «Update preview» skips it; its pages stay in the preview
// from its kept copy and stay live until someone unpublishes them. Asks first, then reloads the site.
import { useMemo, useState } from 'react';

import { CoreClient } from '../../api/core';
import type { SiteView, SourceView } from '../../api/types';
import { useApp } from '../../app-context';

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
        stay reserved for it. You can enable it again at any time.
      </p>
    </>
  );
}

function StateText({ source }: { source: SourceView }) {
  if (source.enabled) return <p>Fetched by «Update preview» and by its own update.</p>;
  return (
    <p data-testid={`source-disabled-${source.id}`}>
      <strong>Disabled.</strong> Not fetched; its pages come from its kept copy, and live pages stay as they are.
    </p>
  );
}

/** The switch of one source, with its confirmation. Working folders have no kept copy: not shown for them. */
export function SourceSwitch({ site, source }: { site: SiteView; source: SourceView }) {
  const { api, reloadSite } = useApp();
  const core = useMemo(() => new CoreClient(api), [api]);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (source.mode === 'working-folder' && source.enabled) return null;
  const verb = source.enabled ? 'Disable' : 'Enable';

  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      await core.setSourceEnabled(site.id, source.id, !source.enabled);
      setAsking(false);
      await reloadSite();
    } catch (e) {
      setError(errorText(e));
      setAsking(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="grid min-w-0 gap-3 border-t pt-4" aria-labelledby={`drawer-switch-${source.id}`}>
      <h3 id={`drawer-switch-${source.id}`}>Fetching</h3>
      <StateText source={source} />
      <div>
        <button
          type="button"
          className={buttonVariants({ variant: 'outline' })}
          disabled={busy}
          data-testid={`source-switch-${source.id}`}
          onClick={() => setAsking(true)}
        >
          {verb} source…
        </button>
      </div>
      {error ? (
        <Note title={`${verb} source`} warning>
          {error}
        </Note>
      ) : null}
      {asking ? (
        <Modal
          title={`${verb} ${source.displayName}?`}
          onClose={() => setAsking(false)}
          testId="source-switch-dialog"
          footer={
            <>
              <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={() => setAsking(false)}>
                Cancel
              </button>
              <button type="button" className={buttonVariants({})} disabled={busy} onClick={() => void apply()}>
                {verb} source
              </button>
            </>
          }
        >
          <ConfirmText source={source} />
        </Modal>
      ) : null}
    </section>
  );
}
