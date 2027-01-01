// What the strip of Pages is drawn from (use-site-path.ts builds it): the three steps' states, the times,
// the review addresses, the running jobs and the pending check.
import type { Job, SiteView } from '../../api/types';
import type { SourceRow, Step1, Step2, Step3 } from './path-state';

export interface PathStripProps {
  site: SiteView;
  /** The sources the strip is about (the site's snapshot sources, else all of them). */
  sources: SiteView['sources'];
  one: Step1;
  /** Card 1's per-source rows when the strip shows several sources; null for one (path-state.ts sourceRows). */
  rows: SourceRow[] | null;
  two: Step2;
  three: Step3;
  previewAt: string | null;
  liveGeneration: number | null;
  liveAt: string | null;
  cacheDueAt: string | null;
  previewBase: string | null;
  /** Pages live serves; 0: nothing is live, whatever the version's number. Null: not known. */
  livePages: number | null;
  /** The live address; null while it would answer «not found». */
  liveUrl: string | null;
  runningPreview: Job | null;
  runningPublish: Job | null;
  jobs: readonly Job[];
  /** The pending check: the time of the shown answer, whether one is in flight, why the last one failed. */
  checkedAt: string | null;
  checking: boolean;
  checkError: string | null;
  onTake: () => void;
  onCheck: () => void;
  /** When the selected snapshot of a source was fetched by the CLI (step1.fetchedElsewhere). */
  fetchedAt: string | null;
}
