// The empty state of a `cli-push` source before its first push: how its pages arrive, with the command.
import type { SourceView } from '../../api/types';
import { CommandLine } from '../../components/command-line';
import { PUSH_COMMAND } from './cli-push';

import { ICON } from '@/components/icons';

export function PushEmptyState({ source, id }: { source: Pick<SourceView, 'id'>; id: string }) {
  return (
    <div
      className="bg-muted/40 grid gap-2 rounded-lg border border-dashed p-4 text-sm"
      data-testid={`push-empty-${source.id}`}
    >
      <p className="flex items-center gap-2 font-semibold">
        <ICON.sourceCli className="text-muted-foreground size-4" aria-hidden="true" />
        Nothing sent yet
      </p>
      <p id={id} className="text-muted-foreground">
        Pages arrive when you run this command in the project folder linked to this site. It sends the pages of content/
        and builds the preview; then they are listed here and on Pages.
      </p>
      <CommandLine command={PUSH_COMMAND} />
    </div>
  );
}
