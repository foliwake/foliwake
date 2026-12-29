# Feature status

Foliwake is an **early beta**: everything below may still change between versions.

"Available" means the feature is in `main` and covered by its tests. It does not mean a particular server runs it.

## Available on main

### Content

| Feature | Notes |
| --- | --- |
| Local Markdown pages and images | Front matter, CommonMark plus GFM tables, local raster images with generated sizes. See [writing content](/guide/writing-content). |
| Site blocks | Blocks defined by the site's frontend code and written as `:::name` in Markdown, checked against the block's fields. |
| Git Markdown connector | Markdown and images from GitHub or GitLab. GitLab deploy tokens are not supported. See [connect a Git repository](/guide/connect-git). |
| Google Docs connector | Explicitly mapped documents. Not every Docs element is supported. |
| Drupal connector | Published article nodes in the configured languages, with images and a generated list per language. Other Drupal content types are not read. |
| Google Drive Markdown connector | Markdown files and images from a Drive folder. In use on a live site. Installed but off until an operator turns it on. See [connect a Google Drive folder](/guide/connect-google-drive). |
| Several sources in one site | Each source owns URL paths; each page has one owning source. |
| Structured content | Models and collections in the site's code; CSV, JSON and JSONL tables from Git or a Markdown folder; references to entities in text, published as previewed. Off until a site turns on `collections`. See [structured content](/guide/structured-content). |
| Drupal editor integration | **Save and update preview**, a review page and publication from Drupal. Needs the module and the integration service. See [publish from Drupal](/guide/drupal-publishing). |

### Publishing

| Feature | Notes |
| --- | --- |
| Preview and selected-page publication | Publication is bound to the preview you reviewed (`--expect`). |
| Unpublish and whole-site rollback | `page unpublish`, `release rollback`. |
| Code rollout through preview | A push to `main` rebuilds every page in preview; **Release** makes code and pages live together. See [roll out frontend code](/guide/code-rollout). |
| Soft checks | A block the code cannot build shows a warning in preview; publication and release refuse it. |
| Branch previews | Branch code with the shared preview content, at `<branch>--<site>--<org>` hosts. See [branch previews](/guide/branch-previews). |
| Organisation in host names | Live `<site>--<org>.<live domain>`; the earlier forms stay served as aliases. |
| Multiple sites | Separate storage, state and hosts per site. |
| Read-only website history | Earlier releases on their own hosts `r-<release>--<site>.<history domain>`, for signed-in admins; served by `foliwake server` on its one port (also on `localhost`). |

### People and tools

| Feature | Notes |
| --- | --- |
| Accounts, organisations and roles | `admin`, `developer`, `author`; invitations by e-mail; sign-in by e-mail link. See [accounts, roles and sign-in](/guide/accounts). |
| Mail | Resend, or no mail with sign-in links printed on the server. |
| CLI sign-in | `foliwake login`, `logout`, `whoami` against a server: `foliwake server` and every Docker install serve the API on the dashboard's address; a dashboard run on its own needs `foliwake api serve` beside it. |
| `foliwake create` | A new frontend project with sample content, tests and GitHub workflows. See [create a site frontend](/guide/create-a-site). |
| Local development | `foliwake dev` with local, preview or live content. See [develop a frontend](/guide/frontend-development). |
| Dashboard | Configuration, sources, preview, publication and new code, behind account sign-in. |
| Docker package | `foliwake docker install`: dashboard, CLI API (`foliwake login` works against it), live, preview, website history and the Drupal editor integration on one address (local or behind your own HTTPS proxy); optional Jaeger traces and Varnish; `docker backup`/`restore`; one archive with the settings that brings a lost server back (`data backup --instance`, run with `docker run`); `update` backs up first and drops cached HTML after. Image published to `ghcr.io/foliwake/foliwake` (public, amd64 and arm64). See [install with Docker](/guide/docker-installation). |
| Code releases from CI | `code deploy --server` with a CI key (`account keys create`, role `ci`: code and branch previews of named sites only); the server fetches the commit from the site's repository with a read token. See [release code from CI](/guide/docker-installation#release-code-from-ci). |

### Delivery

| Feature | Notes |
| --- | --- |
| Delivery service (origin) | Serves the selected release from S3-compatible storage. |
| Varnish cache | Purges after publication; pending refresh is retried by `operation recover`. |
| Cloudflare purge by tag | A purge adapter for an edge cache in front of the Worker origin. |
| Worker origin, first stage | The origin as Cloudflare Workers: delivery and a read broker. Built and configured by the operator. |
| Images resized by a CDN | `media.resize: "cdn"`: one stored copy, sizes from Cloudflare Images. See [configuration and storage](/guide/configuration-storage). |
| Lazy content images | `media.loading: "lazy"` (default): `loading="lazy"` on images after the first section; `"eager"` turns it off. See [configuration and storage](/guide/configuration-storage). |

These Cloudflare parts are available in the code. This page does not say that any site uses them in production.

## In draft

Work in progress, not in `main`:

- Create and link a site from the CLI (`site create`, `site link`), replacing `foliwake init`.
- Preview and publish straight from a linked project folder.
- Sites kept in a database instead of the configuration file, with history.
- A block catalog: each block rendered from its Markdown examples, for developers and authors.
- The remaining commands moved to the new command line (with `--server` and `--json`).

## Planned

- A dashboard for owners of organisations (members, roles, sites), beyond today's installation dashboard.
- Path-based addresses as an alternative to host names per site and branch.
- `npm create foliwake` and published npm packages.
- Sign-in with Google.
- Branch previews with their pages rebuilt against the branch's code.
- Other CDN adapters (Fastly, CloudFront, Akamai).
- A visual page editor.

See [current limitations](/reference/limitations) for what to keep in mind today.
