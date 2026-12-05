// A command to run, on its own line, with a Copy button beside it.
import { CopyButton } from './copy-button';

import { codeBlockClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

export function CommandLine({ command, testId }: { command: string; testId?: string }) {
  return (
    <div className="flex flex-wrap items-center gap-3" data-testid={testId}>
      <code className={cn(codeBlockClass, 'mt-0')}>{command}</code>
      <CopyButton text={command} label={`the command ${command}`} />
    </div>
  );
}
