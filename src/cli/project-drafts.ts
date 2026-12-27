// Where the draft pictures of a project are, for the commands of the open CLI (`asset drafts`, `asset add`, the
// reminders of `preview` and `publish`), named from the folder a command runs in.
import { type DraftsFolder, draftsFolderOf, formerDraftsOf } from '../catalog/index.js';
import { loadProjectConfig } from '../sites/config.js';
import { chooseOptionalConfig } from './config-file.js';
import { siteOnServer } from './site-on-server.js';

export interface ProjectDraftsOptions {
  /** `--config`; undefined: the project of this folder, as every local command chooses it. */
  config: string | undefined;
  /** The site on the server; the project's only site is taken whatever it is called here. */
  site: string | undefined;
}

export interface ProjectDrafts {
  drafts: DraftsFolder;
  /** The usual place, when the project names another folder: pictures left there are not shown. */
  former: DraftsFolder | null;
  /** The folder whose link `foliwake dev` asks about the names. */
  codeRoot: string;
}

/** Null: no configuration is named, and this folder has none. */
export async function projectDrafts({ config, site: id }: ProjectDraftsOptions): Promise<ProjectDrafts | null> {
  const choice = chooseOptionalConfig(config);
  if (choice === null) return null;
  const site = siteOnServer(await loadProjectConfig({ file: choice.file }), id);
  const here = process.cwd();
  return { drafts: draftsFolderOf(site, here), former: formerDraftsOf(site, here), codeRoot: site.codeRoot };
}
