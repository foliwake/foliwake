// Installation › Sites: every site of this configuration with its state, and Add
// site. PROTOTYPE: the site summaries the dashboard already has (no new request); installation-wide
// settings (shared listeners, cache) are not moved here yet.
import { useApp } from '../app-context';
import { setupHash, siteHash } from '../routes';
import { ICON, TONE_ICON } from '../components/icons';
import { PageHeader } from '../components/page-header';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';

export function InstallationSites() {
  const { project, navigate } = useApp();
  return (
    <>
      <PageHeader
        title="Sites"
        description={
          <>
            The sites of <code className="font-mono text-xs">{project.configFile}</code>.
          </>
        }
        actions={
          <Button type="button" onClick={() => navigate(setupHash())}>
            <ICON.add aria-hidden="true" />
            Add site
          </Button>
        }
      />
      <Card className="py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">Site</TableHead>
              <TableHead>State</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {project.sites.map((s) => (
              <TableRow key={s.id} data-site={s.id}>
                <TableCell className="pl-4">
                  <a className="text-primary font-medium underline-offset-4 hover:underline" href={siteHash(s.id, 'overview')}>
                    {s.id}
                  </a>
                </TableCell>
                <TableCell>{s.problem ? (
                    <Badge variant="warning">
                      <TONE_ICON.error aria-hidden="true" />
                      Needs attention: {s.problem.message}
                    </Badge>
                  ) : (
                    <Badge variant="good">
                      <TONE_ICON.ok aria-hidden="true" />
                      Configured
                    </Badge>
                  )}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
    </>
  );
}
