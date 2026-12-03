// «Preview token» of the Settings summary: an admin of the site reads its preview token, for an app that
// embeds the site (`FOLIWAKE_PREVIEW_TOKEN`) or a script. Core (sites.previewToken) checks the role and
// writes the audit line; this asks first, then shows the token once, with copy. Nothing is kept here.
import { useMemo, useState } from 'react';

import { CoreClient, type SitePreviewToken } from '../api/core';
import type { SiteView } from '../api/types';
import { useApp } from '../app-context';

import { CopyButton } from '@/components/copy-button';
import { Modal } from '@/components/modal';
import { Note } from '@/components/note';
import { buttonVariants } from '@/components/ui/button';
import { codeClass, panelClass } from '@/lib/classes';

const errorText = (error: unknown): string => (error instanceof Error ? error.message : 'The token could not be read.');

function TokenView({ shown }: { shown: SitePreviewToken }) {
  return (
    <div className="grid gap-2" data-testid="preview-token-value">
      <p>
        User <code className={codeClass}>{shown.username}</code>, token:
      </p>
      <p className="flex flex-wrap items-center gap-2">
        <code className={`${codeClass} break-all`}>{shown.token}</code>
        <CopyButton text={shown.token} label="preview token" />
      </p>
      <p className="text-muted-foreground text-xs">
        In an app: <code className={codeClass}>FOLIWAKE_PREVIEW_TOKEN</code> in its environment, never in its code. The
        server keeps it as <code className={codeClass}>{shown.variable}</code>.
      </p>
    </div>
  );
}

function ConfirmText({ siteId }: { siteId: string }) {
  return (
    <p>
      Anyone with this token can read every preview page of <strong>{siteId}</strong>. Showing it is recorded with your
      account. Copy it only into an app&rsquo;s environment or a password manager.
    </p>
  );
}

export function PreviewTokenSection({ site }: { site: SiteView }) {
  const { api } = useApp();
  const core = useMemo(() => new CoreClient(api), [api]);
  const [asking, setAsking] = useState(false);
  const [shown, setShown] = useState<SitePreviewToken | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const show = async () => {
    setBusy(true);
    setError(null);
    try {
      setShown(await core.previewToken(site.id));
    } catch (e) {
      setError(errorText(e));
      setAsking(false);
    } finally {
      setBusy(false);
    }
  };

  const close = () => {
    setAsking(false);
    setShown(null);
  };

  return (
    <section className={`${panelClass} mt-4`} aria-label="Preview token" data-testid="preview-token">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2>Preview token</h2>
          <p>For an app or a script that reads this site&rsquo;s preview. Admins of the site only.</p>
        </div>
        <button
          type="button"
          className={buttonVariants({ variant: 'outline' })}
          disabled={busy}
          onClick={() => setAsking(true)}
        >
          Show preview token…
        </button>
      </div>
      {error ? (
        <Note title="Preview token" warning>
          {error}
        </Note>
      ) : null}
      {asking ? (
        <Modal
          title={`Preview token of ${site.id}`}
          onClose={close}
          testId="preview-token-dialog"
          footer={
            shown ? undefined : (
              <>
                <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={close}>
                  Cancel
                </button>
                <button type="button" className={buttonVariants({})} disabled={busy} onClick={() => void show()}>
                  Show token
                </button>
              </>
            )
          }
        >
          {shown ? <TokenView shown={shown} /> : <ConfirmText siteId={site.id} />}
        </Modal>
      ) : null}
    </section>
  );
}
