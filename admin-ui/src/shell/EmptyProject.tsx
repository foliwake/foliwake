import { useApp } from '../app-context';
import { setupHash } from '../routes';

import { ICON } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

export function EmptyProject() {
  const { project, navigate } = useApp();
  return (
    <Card className="mx-auto max-w-xl" data-testid="empty-project">
      <CardHeader>
        <CardTitle>
          <h1 className="text-2xl">No sites yet</h1>
        </CardTitle>
        <CardDescription>
          {project.exists ? 'This configuration file has no sites.' : 'The configuration file does not exist yet.'} Add your first site; saving it {project.exists ? 'adds it to' : 'creates'}{' '}
          <code className="font-mono text-xs">{project.configFile}</code>.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <p className="text-muted-foreground text-sm">Saving configuration never creates a bucket, initializes a site, publishes content or starts services.</p>
        <Button type="button" className="w-fit" onClick={() => navigate(setupHash())}>
          <ICON.add aria-hidden="true" />
          Add site
        </Button>
      </CardContent>
    </Card>
  );
}
