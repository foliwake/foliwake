// The names of a preview job's reported steps (its progress chips and result banner).
import type { ProgressStep } from '../../api/types';

export const STEP_LABEL: Record<ProgressStep['id'], string> = {
  fetching: 'Fetching content',
  checking: 'Checking pages',
  preparing: 'Preparing preview',
  ready: 'Ready to review',
};
