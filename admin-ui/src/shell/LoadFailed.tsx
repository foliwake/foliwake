import { Button } from '@/components/ui/button';

import { CenterScreen } from './SignIn';

/** The dashboard could not load its data: the reason and a way to try again. */
export function LoadFailed({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <CenterScreen role="alert">
      <p>{message}</p>
      <Button type="button" variant="outline" onClick={onRetry}>
        Try again
      </Button>
    </CenterScreen>
  );
}
