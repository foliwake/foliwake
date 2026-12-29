import { grantSchema, requireGrant } from './grants.js';
import { authorsRouter } from './authors/router.js';
import { branchesRouter } from './branches/router.js';
import { channelsRouter } from './channels/router.js';
import { codeRouter } from './code/router.js';
import { contentRouter } from './content/router.js';
import { credentialsRouter } from './credentials/router.js';
import { accountRouter, orgRouter } from './people/router.js';
import { mediaRouter } from './media/router.js';
import { operationsRouter } from './operations/router.js';
import { migrationRouter } from './migration/router.js';
import { pagesRouter } from './pages/router.js';
import { redirectsRouter } from './redirects.js';
import { sitesRouter } from './sites/router.js';
import { sourcesRouter } from './sources/router.js';
import { procedure, router } from './trpc.js';

export const coreRouter = router({
  account: accountRouter,
  authors: authorsRouter,
  branches: branchesRouter,
  channels: channelsRouter,
  code: codeRouter,
  content: contentRouter,
  credentials: credentialsRouter,
  operations: operationsRouter,
  org: orgRouter,
  media: mediaRouter,
  migration: migrationRouter,
  pages: pagesRouter,
  redirects: redirectsRouter,
  sites: sitesRouter,
  sources: sourcesRouter,
  whoami: procedure.output(grantSchema).query(({ ctx }) => requireGrant(ctx.grant)),
});

export type CoreRouter = typeof coreRouter;
