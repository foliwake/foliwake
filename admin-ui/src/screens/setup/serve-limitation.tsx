// The known limitation of a new site, said plainly once it is added: the live and preview listeners load
// sites when they start, and nothing restarts them yet. Shown with the exact command.
import type { RestartRequirement } from '../../api/types';

import { Note } from '@/components/note';

/** The configuration path quoted for a shell, as the server quotes it in its restart commands. */
const shellQuote = (file: string): string => (/[^\w./-]/.test(file) ? JSON.stringify(file) : file);

/** The exact command that makes the running listeners serve a newly added website. */
export const serveAllCommand = (configFile: string): string =>
  `pnpm foliwake serve all --config ${shellQuote(configFile)}`;

/**
 * A known, unresolved workflow limitation, stated plainly: the live and preview listeners load the
 * websites when they start, and nothing restarts them for you. Shown on the whole Preview step (before
 * and after the website is added), with the exact command.
 */
export function ServeLimitation({
  finalized,
  steps,
  configFile,
}: {
  finalized: boolean;
  steps: RestartRequirement[] | null;
  configFile: string;
}) {
  const commands =
    steps && steps.length > 0 ? steps : [{ action: 'Restart serve', reason: '', command: serveAllCommand(configFile) }];
  const restartNow = finalized
    ? 'Restart them now to serve this website'
    : 'Once the site is added, restart them to serve it';
  return (
    <div className="grid gap-2 [&_code]:block" data-testid="serve-limitation">
      <Note title="Known limitation: a restart is needed to serve this website." warning>
        <p>
          The live and preview servers load websites only when they start, and Foliwake does not restart them for you
          yet. {restartNow} (the admin keeps running):
        </p>
        <ul className="grid gap-1.5">
          {commands.map((c) => (
            <li key={c.command}>
              <code data-testid="serve-command">{c.command}</code>
              {c.reason ? <small className="text-muted-foreground"> {c.reason}</small> : null}
            </li>
          ))}
        </ul>
        <p className="text-muted-foreground text-xs">
          Until then the preview and live addresses of this website do not answer. Preparing the preview and publishing
          do not need the restart.
        </p>
      </Note>
    </div>
  );
}
