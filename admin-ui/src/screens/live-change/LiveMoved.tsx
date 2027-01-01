// The one sentence after a question closed by itself (use-question.ts).
import { LIVE_MOVED } from './texts';

export function LiveMoved() {
  return (
    <p role="alert" className="mb-4 text-sm" data-testid="live-moved">
      {LIVE_MOVED}
    </p>
  );
}
