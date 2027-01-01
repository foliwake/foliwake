// The code strip: Next release → Live on one ruled sheet, the one primary (Release…) in its own column,
// and one result slot across the bottom. The release moment uses the publish grammar: the waiting
// segment inks, the sheet lands on Live with the "Code live" stamp, and the slot offers Undo.
// Motion stays off under prefers-reduced-motion (code-strip.css).
import { useState } from 'react';

import { useApp } from '../../app-context';
import type { SiteView } from '../../api/types';
import { PhoneActionBar } from '../../shell/ActionBar';
import { RollbackDialog } from '../live-change/RollbackDialog';
import { liveHostOf } from '../live-change/texts';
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

type Dialog = 'release' | 'rollback' | null;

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

function ReleaseDialog({ site, rollout, onClose }: { site: SiteView; rollout: CodeRollout; onClose: () => void }) {
  const { api } = useApp();
  const ready = rollout.view?.available ? rollout.view : null;
  const pending = ready?.pending;
  if (!ready || !pending) return null;
  const sha = shortSha(pending.sourceRevision) ?? 'the new code';
  const total = ready.pages?.total ?? 0;
  const expect = { preview: pending.previewRelease, code: pending.codeRelease, live: ready.pages?.liveRelease ?? '' };
  return (
    <Confirm
      title={`Release ${sha}?`}
      testId="release-dialog"
      confirmTestId="release-confirm"
      confirmLabel={`Release ${sha}`}
      onClose={onClose}
      onConfirm={() => void rollout.act(() => api.releaseCode(site.id, expect))}
    >
      <p className="text-muted-foreground">Prepared {when(pending.preparedAt)}.</p>
      <p>
        {total === 1 ? 'The live page takes' : `All ${total} live pages take`} the new code, as rebuilt in the preview.
      </p>
    </Confirm>
  );
}

/** «Make previous code live…»: one step back, confirmed like every return to an earlier version. */
function StepBack({ site, rollout, onClose }: { site: SiteView; rollout: CodeRollout; onClose: () => void }) {
  const { api } = useApp();
  const ready = rollout.view?.available ? rollout.view : null;
  const live = ready?.live;
  const back = ready?.rollbackTarget;
  if (!live || !back) return null;
  const sha = shortSha(back.sourceRevision) ?? 'the previous code';
  const from = back.createdAt ? `, from ${when(back.createdAt)}` : '';
  const confirm = (to: string, expectLive: string) => {
    onClose();
    void rollout.act(() => api.rollBack(site.id, to, expectLive));
  };
  return (
    <RollbackDialog
      siteId={site.id}
      request={{
        target: { to: back.siteRelease },
        expectLive: live.siteRelease,
        title: 'Make the previous code live again?',
        lead: `Live goes back to the version before: commit ${sha}${from}. Code and pages return as they were then.`,
        confirmLabel: `Make ${sha} live`,
        what: sha,
      }}
      liveHost={liveHostOf(site)}
      onClose={onClose}
      onConfirm={confirm}
    />
  );
}

export function CodeStrip({ site, rollout }: { site: SiteView; rollout: CodeRollout }) {
  const [dialog, setDialog] = useState<Dialog>(null);
  const close = () => setDialog(null);
  const released = rollout.run?.kind === 'release' && Boolean(rollout.run.finishedAt) && !rollout.run.error;
  return (
    <section aria-labelledby="code-strip-title" className="code-strip mb-6" data-released={released || undefined}>
      <h2 id="code-strip-title" className="sr-only">
        From push to live
      </h2>
      <NextStation site={site} rollout={rollout} />
      <LiveStation site={site} rollout={rollout} onRollback={() => setDialog('rollback')} />
      <ActionColumn rollout={rollout} onRelease={() => setDialog('release')} />
      <ResultSlot siteId={site.id} rollout={rollout} onUndo={() => setDialog('rollback')} />
      {dialog === 'release' ? <ReleaseDialog site={site} rollout={rollout} onClose={close} /> : null}
      {dialog === 'rollback' ? <StepBack site={site} rollout={rollout} onClose={close} /> : null}
    </section>
  );
}
