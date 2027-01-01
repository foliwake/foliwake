// The first run: an installation without sites. The next step for whoever has a project folder, for whoever has none
// (both when this server creates sites), and the dashboard's own setup; no error: an empty list of sites is where
// every installation starts.
import { useCallback } from 'react';

import { useApp } from '../app-context';
import { CommandLine } from '../components/command-line';
import { setupHash } from '../routes';
import { REFS_MS } from '../screens/path/path-state';

import { ICON } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { usePolling } from '@/lib/use-polling';

/** Run in a project folder that exists: links it to a new site on this server. */
export const CONNECT_COMMAND = 'foliwake connect';
/** Makes a project folder and its site on this server. */
export const CREATE_COMMAND = 'foliwake create my-site --create-site';

function Step({ title, note, command }: { title: string; note: string; command: string }) {
  return (
    <div className="grid gap-1.5">
      <h2 className="text-sm font-semibold">{title}</h2>
      <p className="text-muted-foreground text-sm">{note}</p>
      <CommandLine command={command} />
    </div>
  );
}

function FromProjectFolder() {
  return (
    <section className="grid gap-6" aria-label="From your computer" data-testid="first-site-cli">
      <Step title="You have a project folder" note="Connect it, from inside the folder." command={CONNECT_COMMAND} />
      <Step title="You have none yet" note="This makes the folder and its site." command={CREATE_COMMAND} />
    </section>
  );
}

/** A site made in a terminal opens here by itself. */
function useFirstSite() {
  const { api, reloadAll } = useApp();
  const look = useCallback(async () => {
    const project = await api.project().catch(() => null);
    if (project !== null && project.sites.length > 0) await reloadAll();
    return project !== null;
  }, [api, reloadAll]);
  usePolling(look, REFS_MS);
}

function WhereSaved() {
  const { project } = useApp();
  if (project.createsSites) return null;
  return (
    <>
      {' '}
      Saving it {project.exists ? 'adds it to' : 'creates'}{' '}
      <code className="font-mono text-xs">{project.configFile}</code>.
    </>
  );
}

export function EmptyProject() {
  const { project, navigate } = useApp();
  useFirstSite();
  return (
    <Card className="mx-auto max-w-xl" data-testid="empty-project">
      <CardHeader>
        <CardTitle>
          <h1 className="text-2xl">No sites yet</h1>
        </CardTitle>
        {project.exists ? null : <CardDescription>The configuration file does not exist yet.</CardDescription>}
      </CardHeader>
      <CardContent className="grid gap-6">
        {project.createsSites ? <FromProjectFolder /> : null}
        <section className="grid gap-2" aria-labelledby="first-site-setup">
          <h2 id="first-site-setup" className="text-sm font-semibold">
            {project.createsSites ? 'Or here in the dashboard' : 'Here in the dashboard'}
          </h2>
          <p className="text-muted-foreground text-sm">
            Set up the website step by step.
            <WhereSaved />
          </p>
          <Button
            type="button"
            variant={project.createsSites ? 'outline' : 'default'}
            className="w-fit"
            onClick={() => navigate(setupHash())}
          >
            <ICON.add aria-hidden="true" />
            Add your first site
          </Button>
        </section>
      </CardContent>
    </Card>
  );
}
