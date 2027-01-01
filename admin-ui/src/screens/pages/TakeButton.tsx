// The strip's «Update preview (N)» (the main action, or a quieter button in the Sources station while Publish
// leads) and the running update's progress under the Sources figure.
import { formatElapsed, useElapsed } from '../../operations';
import { PreviewProgress } from '../path/PreviewProgress';
import type { PathStripProps } from '../path/strip-props';

import { Spinner } from '@/components/spinner';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** «Update preview (N)»: the main action, or a quieter button in the Sources station while Publish leads. */
export function TakeButton({ props, main, first }: { props: PathStripProps; main: boolean; first: boolean }) {
  const { one, runningPreview } = props;
  const elapsed = useElapsed(runningPreview?.startedAt, runningPreview?.finishedAt ?? null);
  const label = first ? 'Build first preview' : one.button.label;
  return (
    <Button
      type="button"
      size={main ? 'lg' : 'sm'}
      variant={main ? 'default' : 'outline'}
      className={cn(main ? 'w-full @xl:max-w-80' : 'w-fit')}
      disabled={one.button.disabled}
      onClick={props.onTake}
      data-testid="take-into-preview"
      data-kind={one.button.kind}
    >
      {one.state === 'running' ? (
        <>
          <Spinner />
          Updating… {formatElapsed(elapsed)}
        </>
      ) : (
        label
      )}
    </Button>
  );
}

/** The running preview update's steps, with the fetch's progress («Fetching from Drive: 2 of 3»). */
export function UpdateProgress({ props, short }: { props: PathStripProps; short: string }) {
  const job = props.runningPreview;
  if (!job) return null;
  const sync = job.steps.find((s) => s.kind === 'sync' && s.state === 'running');
  const counted = sync?.progress ? `: ${sync.progress.done} of ${sync.progress.total}` : '';
  const fetching = `Fetching from ${short}${counted}`;
  return (
    <PreviewProgress
      job={job}
      jobs={props.jobs}
      title="Update preview"
      className="shadow-none"
      fetching={fetching}
      live={false}
    />
  );
}
