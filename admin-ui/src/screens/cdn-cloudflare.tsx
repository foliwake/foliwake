// Delivery & cache › Cloudflare: what this site configures (variable names and set/missing, never
// values) and the explicit read-only Check (token + zone; it never purges). The
// card says "configured, not verified" until a check ran; the result is shown inline, labelled with
// the configuration revision it tested.
import { useApp } from '../app-context';
import type { CloudflareSiteInspection, CredentialRef, SiteView } from '../api/types';
import { CheckResultView } from '../components/save';
import { checkKey } from './shared';

import { ICON } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { reviewListClass } from '@/lib/classes';

const PLAN_TEXT: Record<string, string> = {
  free: 'Free',
  pro: 'Pro',
  business: 'Business',
  enterprise: 'Enterprise',
};
const PLAN_NOT_SET = 'Not set: purges are paced to the Free plan’s rate limit';

type ConfiguredInspection = Extract<CloudflareSiteInspection, { state: 'configured-not-verified' }>;

function Variable({ credential, testId }: { credential: CredentialRef | null; testId: string }) {
  if (!credential) return <span data-testid={testId}>Not named</span>;
  return (
    <span data-testid={testId}>
      <code>{credential.env}</code> <VariableStatus credential={credential} />
    </span>
  );
}

function VariableStatus({ credential }: { credential: CredentialRef }) {
  if (credential.status === 'set') return <Badge variant="good">Variable set</Badge>;
  return <Badge variant="warning">Variable missing</Badge>;
}

/** How to name Cloudflare in the site's configuration. */
function NotConfigured() {
  return (
    <p className="text-muted-foreground" data-testid="cloudflare-not-configured">
      Not configured for this site. Name it in the site’s <code>cache</code> (<code>"provider": "cloudflare"</code>{' '}
      with <code>zoneIdEnv</code> and <code>purgeTokenEnv</code>, or an entry of <code>cache.providers</code>) to
      purge a Cloudflare cache after each publication.
    </p>
  );
}

/** What the file names: variable names and set/missing, never values. */
function CloudflareSettings({ inspection }: { inspection: ConfiguredInspection }) {
  return (
    <dl className={reviewListClass} data-testid="cloudflare-settings">
      <div>
        <dt>Connection</dt>
        <dd data-testid="cloudflare-state">
          <Badge variant="neutral">Configured, not verified</Badge> Variable names in the file do not prove that the
          token or the zone work. Run Check.
        </dd>
      </div>
      <div>
        <dt>Zone ID</dt>
        <dd>
          <Variable credential={inspection.zoneId} testId="cloudflare-zone" />
        </dd>
      </div>
      <div>
        <dt>Purge token</dt>
        <dd>
          <Variable credential={inspection.purgeToken} testId="cloudflare-token" />
        </dd>
      </div>
      <div>
        <dt>Plan</dt>
        <dd data-testid="cloudflare-plan">{inspection.plan ? PLAN_TEXT[inspection.plan] : PLAN_NOT_SET}</dd>
      </div>
    </dl>
  );
}

interface CloudflareDetailsProps {
  site: SiteView;
  /** This site's Cloudflare settings from `GET /api/cdn-providers`; undefined when the server does not report them. */
  inspection: CloudflareSiteInspection | undefined;
}

/** The Cloudflare card body: settings and the read-only Check, or how to configure it. */
export function CloudflareDetails({ site, inspection }: CloudflareDetailsProps) {
  const app = useApp();
  const key = checkKey(site.id, 'cdn-cloudflare');
  if (!inspection || inspection.state === 'not-configured') return <NotConfigured />;
  const running = app.checks[key]?.state === 'running';
  return (
    <>
      <CloudflareSettings inspection={inspection} />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="text-muted-foreground text-xs">
          Check reads the token and the zone through the Cloudflare API. It never purges and changes nothing.
        </p>
        <button
          type="button"
          className={buttonVariants({ variant: 'outline' })}
          disabled={running || Boolean(site.problem)}
          onClick={() => void app.runCheck(key, () => app.api.checkCloudflare(site.id))}
        >
          <ICON.check aria-hidden="true" />
          Check
        </button>
      </div>
      <CheckResultView run={app.checks[key]} currentRevision={app.project.revision} testId="check-cdn-cloudflare" />
    </>
  );
}
