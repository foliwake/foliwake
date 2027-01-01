// The code strip: Next release → Live on one ruled sheet, the one primary (Release…) in its own column,
// and one result slot across the bottom. The release moment uses the publish grammar: the waiting
// segment inks, the sheet lands on Live with the "Code live" stamp, and the slot offers Undo.
// Motion stays off under prefers-reduced-motion (code-strip.css).
import { useApp } from '../../app-context';
import type { CodeRolloutReady, SiteView } from '../../api/types';
import { PhoneActionBar } from '../../shell/ActionBar';
import { LiveMoved } from '../live-change/LiveMoved';
import { RollbackDialog, type RollbackRequest } from '../live-change/RollbackDialog';
import { liveHostOf, roleReason } from '../live-change/texts';
import { useSiteAccess } from '../live-change/use-live-change';
import { useQuestion } from '../live-change/use-question';
import { shortSha } from '@/lib/commit';
import { Button } from '@/components/ui/button';

import { Confirm } from './code-parts';
import { when } from '@/lib/time';
import { LiveStation } from './LiveStation';
import { NextStation } from './NextStation';
import { releaseBlocked } from './next-release';
import { ResultSlot } from './ResultSlot';
import type { CodeRollout } from './use-code-rollout';
import './code-strip.css';

function ReleaseButton({
  blocked,
  onClick,
  testId = 'release',
}: {
  blocked: string | null;
  onClick: () => void;
  testId?: string;
}) {
  return (
    <Button type="button" className="w-full" disabled={blocked !== null} data-testid={testId} onClick={onClick}>
      Release…
    </Button>
  );
}

function ActionColumn({ rollout, onRelease }: { rollout: CodeRollout; onRelease: () => void }) {
  const ready = rollout.view?.available ? rollout.view : null;
  if (!ready?.pending || rollout.deploying) {
    return (
      <div className="code-action">
        <p className="text-muted-foreground text-center text-xs">Nothing waiting to release.</p>
      </div>
    );
  }
  const blocked = releaseBlocked(ready, rollout.running);
  return (
    <div className="code-action">
      <ReleaseButton blocked={blocked} onClick={onRelease} />
      <p className="text-muted-foreground text-center text-xs">
        {blocked ?? 'Live changes only when you release. Every page takes the new code.'}
      </p>
      <PhoneActionBar>
        <ReleaseButton blocked={blocked} onClick={onRelease} testId="release-phone" />
      </PhoneActionBar>
    </div>
  );
}

interface ReleaseRequest {
  expect: { preview: string; code: string; live: string };
  sha: string;
  total: number;
  preparedAt: string;
}

function releaseRequest({ pending, pages }: CodeRolloutReady): ReleaseRequest | null {
  if (!pending) return null;
  return {
    expect: { preview: pending.previewRelease, code: pending.codeRelease, live: pages?.liveRelease ?? '' },
    sha: shortSha(pending.sourceRevision) ?? 'the new code',
    total: pages?.total ?? 0,
    preparedAt: pending.preparedAt,
  };
}

interface ReleaseDialogProps {
  request: ReleaseRequest;
  onClose: () => void;
  onConfirm: () => void;
}

function ReleaseDialog({ request, onClose, onConfirm }: ReleaseDialogProps) {
  const { sha, total, preparedAt } = request;
  return (
    <Confirm
      title={`Release ${sha}?`}
      testId="release-dialog"
      confirmTestId="release-confirm"
      confirmLabel={`Release ${sha}`}
      onClose={onClose}
      onConfirm={onConfirm}
    >
      <p className="text-muted-foreground">Prepared {when(preparedAt)}.</p>
      <p>
        {total === 1 ? 'The live page takes' : `All ${total} live pages take`} the new code, as rebuilt in the preview.
      </p>
    </Confirm>
  );
}

/** «Make previous code live…»: one step back, confirmed like every return to an earlier version. */
function stepBackRequest({ live, rollbackTarget: back }: CodeRolloutReady): RollbackRequest | null {
  if (!live || !back) return null;
  const sha = shortSha(back.sourceRevision) ?? 'the previous code';
  const from = back.createdAt ? `, from ${when(back.createdAt)}` : '';
  return {
    target: { to: back.siteRelease },
    expectLive: live.siteRelease,
    title: 'Make the previous code live again?',
    lead: `Live goes back to the version before: commit ${sha}${from}. Code and pages return as they were then.`,
    confirmLabel: `Make ${sha} live`,
    what: sha,
  };
}

const releaseAbout = ({ expect }: ReleaseRequest) => `${expect.live} ${expect.preview}`;
const stepBackAbout = ({ expectLive }: RollbackRequest) => expectLive;

export function CodeStrip({ site, rollout }: { site: SiteView; rollout: CodeRollout }) {
  const { api } = useApp();
  const ready = rollout.view?.available ? rollout.view : null;
  const live = ready?.live?.siteRelease ?? null;
  const release = useQuestion(ready && `${live} ${ready.pending?.previewRelease}`, releaseAbout);
  const back = useQuestion(live, stepBackAbout);
  const mayGoBack = roleReason(useSiteAccess(site.id), 'release.rollback') === null;
  const backRequest = ready && mayGoBack ? stepBackRequest(ready) : null;
  const askBack = backRequest && (() => back.ask(backRequest));
  const askRelease = () => {
    const request = ready && releaseRequest(ready);
    if (request) release.ask(request);
  };
  const confirmRelease = ({ expect }: ReleaseRequest) => void rollout.act(() => api.releaseCode(site.id, expect));
  const confirmBack = (to: string, expectLive: string) => {
    back.close();
    void rollout.act(() => api.rollBack(site.id, to, expectLive));
  };
  const released = rollout.run?.kind === 'release' && Boolean(rollout.run.finishedAt) && !rollout.run.error;
  return (
    <>
      {release.isClosed || back.isClosed ? <LiveMoved /> : null}
      <section aria-labelledby="code-strip-title" className="code-strip mb-6" data-released={released || undefined}>
        <h2 id="code-strip-title" className="sr-only">
          From push to live
        </h2>
        <NextStation site={site} rollout={rollout} />
        <LiveStation site={site} rollout={rollout} onRollback={askBack} />
        <ActionColumn rollout={rollout} onRelease={askRelease} />
        <ResultSlot siteId={site.id} rollout={rollout} onUndo={askBack} />
      </section>
      {release.request ? (
        <ReleaseDialog
          request={release.request}
          onClose={release.close}
          onConfirm={() => release.request && confirmRelease(release.request)}
        />
      ) : null}
      {back.request ? (
        <RollbackDialog
          siteId={site.id}
          request={back.request}
          liveHost={liveHostOf(site)}
          onClose={back.close}
          onConfirm={confirmBack}
        />
      ) : null}
    </>
  );
}
