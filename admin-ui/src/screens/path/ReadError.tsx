// The read error of the path's screens (design 2026-11-13 §4 read.error, §6): the release view could
// not be read; the previous state stays on screen, marked with the time it was read, with Retry.
import { CircleAlert } from 'lucide-react';

import { whenPrepared } from '../shared';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { textButtonClass } from '@/lib/classes';

export interface ReadErrorProps {
  error: string | null;
  /** When the shown state was read successfully (null: never). */
  okAt: string | null;
  loading: boolean;
  onRetry: () => void;
}

export function ReadError({ error, okAt, loading, onRetry }: ReadErrorProps) {
  if (error === null) return null;
  const shown = okAt ? ` Showing data from ${whenPrepared(okAt)}.` : '';
  return (
    <Alert variant="destructive" className="mb-4" role="alert" data-testid="read-error">
      <CircleAlert aria-hidden="true" />
      <AlertDescription>
        <p>
          The site state could not be read: {error}.{shown}{' '}
          <button type="button" className={textButtonClass} onClick={onRetry} disabled={loading}>
            Retry
          </button>
        </p>
      </AlertDescription>
    </Alert>
  );
}
