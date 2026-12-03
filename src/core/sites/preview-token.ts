// `sites.previewToken`: shows a site's preview token to an admin of the site, so that an app developer
// can read the preview (HTTP Basic, user `preview`) without asking the installation's operator. Admins
// of the site's organisation and the installation only; every answer writes an audit line (who, when,
// which site, never the value). Refused where no audit can be written (no accounts here).
import { z } from 'zod';

import { previewTokenOf } from '../../server/one-port/preview-tokens.js';
import { SITE_ID } from '../../sites/config.js';
import { DEFAULT_ORG } from '../../sites/org.js';
import { refusal } from '../errors.js';
import { requireGrant, requireSiteAccess } from '../grants.js';
import type { CoreContext } from '../trpc.js';

export const sitePreviewTokenInput = z.strictObject({ site: z.string().regex(SITE_ID) });

/** The token itself: this operation's purpose. `variable` names where the server keeps it. */
export const sitePreviewTokenSchema = z.object({
  site: z.string(),
  username: z.literal('preview'),
  token: z.string(),
  variable: z.string(),
});

export type SitePreviewToken = z.output<typeof sitePreviewTokenSchema>;

export const PREVIEW_TOKEN_AUDIT_ACTION = 'site.preview_token.shown';

const noAudit = () =>
  refusal(
    'PREVIEW_TOKEN_NO_AUDIT',
    'refused',
    'This server has no accounts to record who saw the token; read the variable on the server.',
  );

const noToken = () => refusal('PREVIEW_TOKEN_NOT_SET', 'refused', 'This site has no preview token on this server.');

export async function showPreviewToken(
  ctx: CoreContext,
  input: z.output<typeof sitePreviewTokenInput>,
): Promise<SitePreviewToken> {
  const site = await requireSiteAccess(ctx, input.site, 'site.admin');
  const people = ctx.runtime.people;
  if (!people) throw noAudit();
  const settings = await ctx.runtime.siteSettings(site.id);
  const token = previewTokenOf(settings);
  if (token === null || settings.previewTokenEnv === null) throw noToken();
  const org = site.org ?? DEFAULT_ORG;
  people.audit(
    { action: PREVIEW_TOKEN_AUDIT_ACTION, org, details: { site: site.id } },
    requireGrant(ctx.grant).principal,
  );
  return { site: site.id, username: 'preview', token, variable: settings.previewTokenEnv };
}
