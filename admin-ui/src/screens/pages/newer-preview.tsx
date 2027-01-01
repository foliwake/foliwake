// The one line that offers a later preview while something is chosen in the one on the screen. Showing it starts a
// fresh choice (kept-selection.ts), once it was read.
import { textButtonClass } from '@/lib/classes';

export function NewerPreview({ onShow }: { onShow: () => void }) {
  return (
    <p role="status" className="text-muted-foreground mb-4 text-sm" data-testid="newer-preview">
      A newer preview is ready.{' '}
      <button type="button" className={textButtonClass} onClick={onShow}>
        Show it
      </button>
    </p>
  );
}
