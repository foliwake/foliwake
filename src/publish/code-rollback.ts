// `code rollback`, moved from code-promote.ts: live goes back to code from its committed history, with its content.
import { isCodeReleaseId } from './code.js';
import type { codeTarget, promotionOrder } from './code-promote.js';
import { PublishError } from './errors.js';
import type { PublisherCore } from './publisher-core.js';
import type { RollbackRequest } from './publisher-requests.js';
import type { PublishResult } from './publisher-types.js';
import { normalizeSourceRepository } from './records.js';
import { refuseOtherLive } from './request-checks.js';
import type { PublisherSteps } from './step-types.js';

type Order = ReturnType<typeof promotionOrder>;
type Target = ReturnType<typeof codeTarget>;

export type RollbackCodeSteps = Pick<
  PublisherSteps,
  'newIntent' | 'guarded' | 'terminal' | 'requireLive' | 'walkChain'
> &
  Pick<PublisherSteps, 'liveCode' | 'commitLoop'> &
  Pick<Order, 'setCodeBase' | 'codeSequenceMark'> &
  Target;

/** `code rollback`: live goes back to a code release from its committed history, content kept. */
export function rollbackCodeOp({ db, site, ts }: PublisherCore, steps: RollbackCodeSteps) {
  const { newIntent, guarded, terminal, requireLive, walkChain, setCodeBase, codeSequenceMark } = steps;
  const { liveCode, buildCodeTarget, commitLoop } = steps;

  async function rollbackCode({
    to,
    requestedBy,
    expectLive,
    acceptWiderSitemap,
  }: RollbackRequest = {}): Promise<PublishResult> {
    const intent = newIntent('rollback_code', { requestedBy, rollbackTo: typeof to === 'string' ? to : null });
    if (acceptWiderSitemap) intent.accept_wider_sitemap = acceptWiderSitemap;
    intent.code_release = typeof to === 'string' ? to : null;
    return guarded(intent, async () => {
      if (!isCodeReleaseId(to)) {
        throw new PublishError('PUBLISH_BAD_REQUEST', '`to` must be a code release ID (cd_<64 hex>).');
      }
      const live = await requireLive();
      refuseOtherLive(intent, expectLive, live);
      setCodeBase(intent, live);
      const chain = await walkChain(live.srId, null);
      const found = chain.visited.filter((item) => item.record.code_release === to);
      if (found.length === 0) {
        throw new PublishError(
          'PUBLISH_ROLLBACK_TARGET_UNKNOWN',
          `${to} was never live on ${site} (not on the committed chain).`,
        );
      }
      intent.rollback_site_release = found[0].id; // newest committed site release with that code
      const withRevision = found.find((item) => item.record.source_revision);
      intent.source_revision = withRevision?.record.source_revision ?? null;
      const sourceRepository = normalizeSourceRepository(withRevision?.record.source_repository);
      if (sourceRepository) intent.source_repository = sourceRepository;
      db.saveIntent(intent, ts());
      if (live.sr.code_release === to) {
        return terminal(intent, 'noop', null, `Live already uses ${to}; nothing to roll back.`);
      }
      // A rollback keeps the deployment ordering mark: an older delayed
      // deployment cannot re-promote what was rolled back.
      const mark = await codeSequenceMark(live);
      if (mark !== null) intent.code_sequence = mark;
      const artifact = await liveCode.verify(intent.operation_id, to);
      await buildCodeTarget(intent, live, artifact);
      return commitLoop(intent);
    });
  }

  return { rollbackCode };
}
