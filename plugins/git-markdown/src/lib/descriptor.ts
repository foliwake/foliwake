// What git-markdown declares to the engine (contract §3): its identity, the settings form (repository,
// branch, folder, provider, and the optional Drive art folder `driveImages`), the credentials it may use,
// its capabilities and its help text, and the file types the engine downloads for it.
import type { CredentialField, ObjectSchema, PluginDescriptor } from 'foliwake/plugin-api';

import { MEDIA_TYPES } from './media-types.js';

export const GIT_MARKDOWN_ID = 'git-markdown';
export const GIT_MARKDOWN_NORMALIZATION = 'git-markdown/1';

/** What the engine downloads for this connector (GAC-1/GAC-2: a download filter, never a listing filter). */
export const INCLUDE = Object.freeze({
  extensions: Object.freeze(['.md', ...Object.keys(MEDIA_TYPES)]),
  hidden: false,
});

const REPOSITORY_DESCRIPTION =
  'https address of the content repository, e.g. https://github.com/acme/site-content or ' +
  'https://gitlab.com/acme/site-content. No user name, password or token in the address.';
const BRANCH_DESCRIPTION =
  'Content branch to read, e.g. main. It is resolved to one commit per sync; ' +
  'it is independent of the frontend code branch.';
const SUBFOLDER_DESCRIPTION = 'Folder inside the repository that holds the pages (empty: the repository root).';
const USERNAME_DESCRIPTION =
  'Optional user name sent with the token for Git over HTTPS (ls-refs). Default: x-access-token (GitHub), ' +
  'oauth2 (GitLab). Only used when a token is set. Note: GitLab deploy tokens are NOT supported — the engine ' +
  'also reads the GitLab REST API, which does not accept deploy tokens; use a personal, project or group ' +
  'access token (read_api, read_repository).';
const PROVIDER_DESCRIPTION =
  'auto (default): github.com is read as GitHub and gitlab.com as GitLab. Set "gitlab" for a self-managed ' +
  'GitLab on another host. Other hosts are not supported.';
const DRIVE_FOLDER_DESCRIPTION =
  'The Drive art folder (drive.google.com/drive/folders/<ID>), shared with the account (Viewer). Images whose ' +
  'path starts with the prefix are read from it by the rest of the path; every other image comes from the ' +
  'commit. A Drive-only change needs a sync (no Git push triggers one). Not part of the upstream binding.';
const ART_LIBRARY_DESCRIPTION =
  'Art keys (`art:<key>`): the shared manifest, a file at the root of the Drive art folder ' +
  '(default "art-library.json"). Every source that uses the same art folder shares it.';
const ART_MANIFEST_DESCRIPTION =
  'Art keys: this repository\'s manifest, a path below the pages folder (default "art-manifest.json"); ' +
  'its entries override the library per key and country.';
const SERVICE_ACCOUNT_DESCRIPTION =
  'driveImages.auth "service-account": the JSON key of a service account the Drive art folder is shared with ' +
  '(Viewer). Scope: drive.readonly.';
const TOKEN_DESCRIPTION =
  'Read-only access token for a private repository (GitHub: a fine-grained token with contents: read; ' +
  'GitLab: a personal, project or group access token with read_api and read_repository — deploy tokens are ' +
  'not supported). The site configuration names an environment variable; the engine sends the token only to ' +
  'the repository host. Leave unset for a public repository.';

/** `driveImages`: images below the prefix come from one Google Drive folder (drive-images.ts, drive-art.ts). */
const DRIVE_IMAGES_SCHEMA: ObjectSchema = {
  type: 'object',
  title: 'Images from a Google Drive folder',
  properties: {
    auth: {
      type: 'string',
      title: 'Google authentication',
      description: 'service-account (a JSON key in credentials.serviceAccountKey) or oauth-refresh-token.',
      enum: ['service-account', 'oauth-refresh-token'],
    },
    folderId: {
      type: 'string',
      title: 'Drive folder ID',
      description: DRIVE_FOLDER_DESCRIPTION,
      minLength: 10,
      maxLength: 200,
    },
    prefix: {
      type: 'string',
      title: 'Image path prefix',
      description: 'Folder path below the pages folder that maps to the Drive folder (default "art").',
      minLength: 1,
      maxLength: 200,
    },
    library: {
      type: 'string',
      title: 'Shared art library',
      description: ART_LIBRARY_DESCRIPTION,
      minLength: 6,
      maxLength: 200,
    },
    manifest: {
      type: 'string',
      title: 'Art manifest of this repository',
      description: ART_MANIFEST_DESCRIPTION,
      minLength: 6,
      maxLength: 200,
    },
  },
  required: ['auth', 'folderId'],
};

const CONFIG_SCHEMA: ObjectSchema = {
  type: 'object',
  title: 'Git repository',
  properties: {
    repository: {
      type: 'string',
      title: 'Repository URL',
      description: REPOSITORY_DESCRIPTION,
      kind: 'url',
      pattern: '^https://',
      minLength: 9,
      maxLength: 2048,
    },
    branch: {
      type: 'string',
      title: 'Branch',
      description: BRANCH_DESCRIPTION,
      minLength: 1,
      maxLength: 255,
      default: 'main',
    },
    subfolder: { type: 'string', title: 'Subfolder', description: SUBFOLDER_DESCRIPTION, maxLength: 1000 },
    username: {
      type: 'string',
      title: 'Token user name',
      description: USERNAME_DESCRIPTION,
      minLength: 1,
      maxLength: 256,
    },
    provider: {
      type: 'string',
      title: 'Provider',
      description: PROVIDER_DESCRIPTION,
      enum: ['auto', 'github', 'gitlab'],
    },
    // Text in Git, art in Drive (drive-images.ts, drive-art.ts).
    driveImages: DRIVE_IMAGES_SCHEMA,
  },
  required: ['repository', 'branch'],
};

/** A Google credential of `driveImages`, optional like every credential of this plugin. */
const googleCredential = (name: string, label: string, description: string): CredentialField => ({
  name,
  label,
  required: false,
  description,
});

// Google credentials of `driveImages`: the same names as google-drive-markdown (resolved by the engine).
const CREDENTIALS: CredentialField[] = [
  googleCredential('serviceAccountKey', 'Service-account JSON key (Drive images)', SERVICE_ACCOUNT_DESCRIPTION),
  googleCredential('oauthClientId', 'OAuth client ID (Drive images)', 'driveImages.auth "oauth-refresh-token".'),
  googleCredential(
    'oauthClientSecret',
    'OAuth client secret (Drive images)',
    'driveImages.auth "oauth-refresh-token".',
  ),
  googleCredential(
    'oauthRefreshToken',
    'OAuth refresh token (Drive images)',
    'driveImages.auth "oauth-refresh-token": a refresh token granted for drive.readonly.',
  ),
  { name: 'token', label: 'Access token', required: false, description: TOKEN_DESCRIPTION },
];

const HELP_SUMMARY =
  'Reads Foliwake Markdown pages and their local images from one branch of a GitHub or GitLab repository, ' +
  'pinned to one commit per sync. The engine downloads and verifies the files; nothing is checked out, run ' +
  'or pushed.';

const SUPPORTED = [
  'github.com and gitlab.com repositories (public, or private with a read-only token); ' +
    'self-managed GitLab with provider "gitlab"',
  'Foliwake Markdown files (*.md) with front matter (id, path, title) and component fences under the chosen folder',
  'Local raster images (jpg, jpeg, png, gif, webp, avif) referenced relative to the page and stored in the ' +
    'same commit',
  'With driveImages: images below the art prefix read from one Google Drive folder (read-only), verified against ' +
    "Drive's checksum and reused across syncs while unchanged",
  'On a site with data files (`files`): linked GeoJSON, MP3 and allowed text files, their companion records, ' +
    "companion files and narration sidecars from the same commit, with the engine's types and size limits",
];

const UNSUPPORTED = [
  'Other Git hosts (including GitHub Enterprise Server), ssh://, git:// and other transports; ' +
    'addresses with embedded credentials',
  'GitLab deploy tokens (the engine also reads the GitLab REST API, which does not accept deploy tokens)',
  'Git LFS objects (pointer files are reported as errors, data files included)',
  'Submodules (never fetched; an unused one is a warning, an image a page references inside one is an error)',
  'Symbolic links (a linked Markdown file or image is an error; links are never followed)',
  'Files and folders whose names start with "." (not read; a hidden image a page needs is an error)',
  'Repository hooks, filters, builds or scripts (never executed)',
  'Writing to the repository (no push)',
  'With driveImages: Drive shortcuts, Google Docs/Drawings files as images, a sync started by a Drive change',
];

export const descriptor: PluginDescriptor = {
  id: GIT_MARKDOWN_ID,
  displayName: 'Git repository (Markdown)',
  packageVersion: '0.2.0', // the registry records the version from package.json
  apiVersion: 1,
  normalizationVersion: GIT_MARKDOWN_NORMALIZATION,
  configSchema: CONFIG_SCHEMA,
  credentialSchema: CREDENTIALS,
  capabilities: {
    readMode: 'immutable-revision',
    media: true,
    originKinds: ['file'],
    preservesLayout: true,
    dialects: ['blocks-v3'],
  },
  help: { summary: HELP_SUMMARY, links: [], supported: SUPPORTED, unsupported: UNSUPPORTED },
};
