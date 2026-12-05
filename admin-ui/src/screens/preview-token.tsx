// Settings › Preview token: an admin of the site reads its preview token, for an app that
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
import { codeClass, panelClass, reviewListClass } from '@/lib/classes';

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

function TokenFacts({ site }: { site: SiteView }) {
  const env = site.raw.previewTokenEnv ?? null;
  const missing = site.previewToken?.status === 'missing';
  return (
    <dl className={reviewListClass}>
      <div>
        <dt>Token</dt>
        <dd data-testid="preview-token-status">
          {!env
            ? 'Not set. Name its variable on the Addresses tab.'
            : missing
              ? 'Variable not set on the server'
              : 'Set'}
        </dd>
      </div>
      <div>
        <dt>Who can show it</dt>
        <dd>Admins of {site.id}</dd>
      </div>
      {env ? (
        <div>
          <dt>Server variable</dt>
          <dd>
            <code className={codeClass}>{env}</code>
          </dd>
        </div>
      ) : null}
    </dl>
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

  const env = site.raw.previewTokenEnv ?? null;
  return (
    <section className={panelClass} aria-labelledby="preview-token-title" data-testid="preview-token">
      <header className="grid gap-1">
        <h2 id="preview-token-title">Preview token</h2>
        <p className="text-muted-foreground">Lets an app or a script read the preview of {site.id}.</p>
      </header>
      <TokenFacts site={site} />
      {env ? (
        <div className="border-t pt-4">
          <button type="button" className={buttonVariants({})} disabled={busy} onClick={() => setAsking(true)}>
            Show token…
          </button>
        </div>
      ) : null}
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
