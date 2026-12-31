// Which site of a project on this computer a command means that names the site on a server.
import { type ProjectConfig, type Site, chooseSite } from '../sites/config.js';
import { refuseEmptySite } from '../sites/config-types.js';

/** The project's only site, whatever it is called here; one of several by its id. */
export function siteOnServer(project: ProjectConfig, id: string | undefined): Site {
  refuseEmptySite(id);
  const isOnly = project.sites.size === 1;
  return chooseSite(project, isOnly ? undefined : id);
}
