// A short explanatory note (info) or a warning, with a bold lead-in.
import { Info, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

import { Alert, AlertDescription } from './ui/alert';

export function Note({ title, children, warning = false }: { title: ReactNode; children?: ReactNode; warning?: boolean }) {
  const Icon = warning ? TriangleAlert : Info;
  return (
    <Alert variant={warning ? 'warning' : 'info'} data-slot="note">
      <Icon aria-hidden="true" />
      <AlertDescription>
        <div>
          <strong>{title}</strong> {children}
        </div>
      </AlertDescription>
    </Alert>
  );
}
