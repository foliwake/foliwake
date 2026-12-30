// How a preview the removal waited for ended when it did not simply succeed, in words and as what is thrown.
import type { PreviewWork } from './preview-work';

const whyNoPreview = ({ state, error }: PreviewWork): string => {
  if (state === 'cancelled') return 'The preview was cancelled.';
  return error?.message ?? 'The server does not say why the preview failed.';
};

/** The preview ended without success: its own reason. */
export class PreviewFailed extends Error {
  readonly code: string;

  constructor(preview: PreviewWork) {
    super(whyNoPreview(preview));
    this.code = preview.state === 'cancelled' ? 'PREVIEW_CANCELLED' : (preview.error?.code ?? 'PREVIEW_FAILED');
  }
}

/** The preview that was followed had stopped halfway, and is over now: the plan is read anew, whatever came of it. */
export class PreviewClosed extends Error {
  readonly code = 'PREVIEW_CLOSED';
  readonly preview: PreviewWork;

  constructor(preview: PreviewWork) {
    super('The preview had stopped halfway.');
    this.preview = preview;
  }
}

export const closedText = (preview: PreviewWork): string =>
  preview.state === 'succeeded'
    ? 'The preview was made after all.'
    : `The preview was not made: ${whyNoPreview(preview)}`;
