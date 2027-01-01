// The previews of a site a removal has to wait for: which one there is, and reading it until it is over. One whose work
// stopped halfway does not end by itself, so it is told apart from one that runs, wherever it is met. No React here.
import { pollDelay } from '../../storage/run/latest-read';
import { isUndecided } from './answers';
import { type PreviewWork, isOver, isRunning, jobsIn, operationIn, operationsIn } from './preview-work';
import type { RemovalServer } from './removal-run';

const POLL_MS = 1500;
/** Reads of an operation that fail in a row, with growing pauses (about four minutes), before the run gives up. */
const MAX_FAILED_READS = 10;

/** The admin server keeps its jobs in memory: one it does not know was made by a server that was stopped since. */
class PreviewForgotten extends Error {
  readonly code = 'PREVIEW_FORGOTTEN';

  constructor() {
    super('The server does not know the preview any more: it was started again meanwhile.');
  }
}

export interface FollowedPreview {
  preview: PreviewWork;
  /** It had stopped halfway, and something else than its own work ended it. */
  wasStopped: boolean;
}

export interface PreviewPorts {
  server: Pick<RemovalServer, 'operation' | 'jobs' | 'operations'>;
  site: string;
  pause: (ms: number) => Promise<void>;
  /** After each read of one that is not over. */
  show: (now: FollowedPreview) => void;
}

/** The preview that stopped halfway and has to be finished before another one starts; null: there is none. */
export const stoppedIn = (previews: readonly PreviewWork[]): PreviewWork | null =>
  previews.find((preview) => preview.isStopped) ?? null;

const unfinishedIn = (previews: readonly PreviewWork[]): PreviewWork | null =>
  previews.find(isRunning) ?? stoppedIn(previews);

export function previewFollower({ server, site, pause, show }: PreviewPorts) {
  const recorded = async () => operationsIn(await server.operations(), site);

  async function readAgain({ id, from }: PreviewWork): Promise<PreviewWork> {
    if (from === 'operation') return operationIn(await server.operation(id), site, id);
    const found = jobsIn(await server.jobs(), site).find((one) => one.id === id);
    if (found === undefined) throw new PreviewForgotten();
    return found;
  }

  const all = async () => [...jobsIn(await server.jobs(), site), ...(await recorded())];

  return {
    /** One that is being made, and ends by itself. */
    running: async (): Promise<PreviewWork | null> => (await all()).find(isRunning) ?? null,

    stopped: async (): Promise<PreviewWork | null> => stoppedIn(await recorded()),

    /** Either of them; one that is being made comes first. */
    unfinished: async (): Promise<PreviewWork | null> => unfinishedIn(await all()),

    /** The same among those core recorded: one may look as if it ran for a while after its server died. */
    unfinishedOfCore: async (): Promise<PreviewWork | null> => unfinishedIn(await recorded()),

    /**
     * Until the preview is over; a read that fails is made again after a pause. Once it stopped it counts as stopped to
     * the end: while a recovery works on it, it looks as if it ran.
     */
    async follow(preview: PreviewWork): Promise<FollowedPreview> {
      let now: FollowedPreview = { preview, wasStopped: preview.isStopped };
      let failures = 0;
      show(now);
      while (!isOver(now.preview)) {
        await pause(pollDelay(POLL_MS, failures));
        try {
          const read = await readAgain(preview);
          now = { preview: read, wasStopped: now.wasStopped || read.isStopped };
          failures = 0;
          show(now);
        } catch (error) {
          failures += 1;
          if (!isUndecided(error) || failures >= MAX_FAILED_READS) throw error;
        }
      }
      return now;
    },
  };
}
