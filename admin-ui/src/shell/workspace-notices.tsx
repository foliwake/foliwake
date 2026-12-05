// The workspace's own notices: problems of the configuration file, a site that cannot be shown, and the toast.
import { INSTALLATION_SITES_HASH } from '../routes';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';

export function ProjectProblems({ problems }: { problems?: string[] }) {
  if (!problems || problems.length === 0) return null;
  return (
    <Alert variant="destructive" className="mb-6" role="alert" data-testid="project-problems">
      <AlertTitle>
        <h2>The configuration file has problems</h2>
      </AlertTitle>
      <AlertDescription>
        <ul className="list-disc pl-5">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
        <p className="text-muted-foreground">
          The CLI refuses this file until they are fixed. Saving through the dashboard is refused while they remain.
        </p>
      </AlertDescription>
    </Alert>
  );
}

export function SiteUnavailable({ message }: { message: string }) {
  return (
    <Alert variant="destructive" role="alert">
      <AlertTitle>
        <h1 className="text-lg">Site not available</h1>
      </AlertTitle>
      <AlertDescription>
        <p>{message}</p>
        <p className="text-muted-foreground">
          Choose another site in the site switcher, or see{' '}
          <a className="text-primary underline-offset-4 hover:underline" href={INSTALLATION_SITES_HASH}>
            all sites
          </a>
          . Other sites are unaffected.
        </p>
      </AlertDescription>
    </Alert>
  );
}

export function Toast({ text }: { text: string | null }) {
  const shown =
    'bg-foreground text-background fixed right-4 bottom-4 z-50 max-w-sm rounded-lg px-4 py-3 text-sm shadow-lg';
  return (
    <div role="status" aria-live="polite" className={text ? shown : 'sr-only'}>
      {text}
    </div>
  );
}
