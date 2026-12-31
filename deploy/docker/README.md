# Foliwake Docker image

One container, one port, one volume. The user guide is [website/guide/docker-installation.md](../../website/guide/docker-installation.md) (start, settings, domains, backups).

**Running it: `foliwake docker install`** (in [`@foliwake/cli`](https://github.com/foliwake/foliwake-js/tree/main/packages/cli), the engine's CLI plugin, so `npx foliwake docker install` works too). The CLI asks for the settings, writes a Compose project per instance to `~/.config/foliwake/docker/<name>/` (`compose.yaml` from the template `config/docker/compose.yaml` shipped in `@foliwake/cli`; `.env`, mode 0600), pulls, runs `docker compose up -d --wait` and prints the owner's sign-in link. Instances are found by their `dev.foliwake.instance` labels (`foliwake docker list`); `status`, `start`/`stop`/`restart`, `logs`, `link`, `update`, `configure`, `remove` and `exec` act on them by name. It needs Docker Compose 2.24 or newer. Running the image with `docker run` or with `compose.yaml` below is the fallback, and for maintainers.

| File | Purpose |
| --- | --- |
| `Dockerfile` | The image: engine, dashboard, connectors (Drupal, Git Markdown, Google Docs, Google Drive Markdown; all on by default). Entry point `foliwake server`. Build context: the repository root. |
| `bin/foliwake` | The CLI in the image, with the generated `/data/foliwake.env` loaded (the container environment wins). |
| `compose.yaml` | Optional: the same image under Compose, by hand (Jaeger in the `observability` profile, with `compose.observability.yaml`); for maintainers and as the fallback. `config/docker/compose.yaml` of `@foliwake/cli`, the template of `foliwake docker`, keeps its image, ports, hardening and Jaeger configurations (test/docker/compose-template.test.js). |
| `write-version.mjs` | Build step: writes `/app/version.json` ([below](#which-build-an-image-is)). |
| `jaeger/` | The Jaeger configurations of the profile (memory, Badger); in the template of `foliwake docker` as environment variables (`--config=env:…`). |
| `smoke-test.mjs` | The owner's flow against a real container (below). |
| `published-cli-test.mjs` | A published command line against an image (below). |

Workflows in `.github/workflows/`:

- `image-build.yml` builds the image for amd64 and arm64 into a folder, without any rights to the registry.
- `docker-image.yml` runs that for pull requests, forks and `main`. For a push to `main` of this repository its job
  `publish` sends the image as `:sha-<short>`, and as `:main` while the commit is the newest one.
- `release.yml` releases what `CHANGELOG.md` asks for, once a person has approved it: `:X.Y.Z`, `:X.Y`, `:latest`
  ([RELEASING.md](../../RELEASING.md)).

## How it runs

`foliwake server` (src/server/one-port/) starts, in one process:

- the dashboard (src/admin/server.ts) and the API (src/http/server.ts: core, `foliwake login`, `/device`), sharing one sign-in state;
- the live and preview origins of every site, following the server's site store (server mode): a site added or changed is served without a restart;
- one listener on `FOLIWAKE_PORT` (8080) that hands each request to its part by Host and path: the public origin's host → API (`/api/rpc`, `/api/auth/*`, `/device`) or dashboard; `*.<preview domain>` → preview; `*.<history domain>` → website history; any other host → live;
- website history (src/history/, started by the dashboard: src/admin/history-start.ts): past versions on `r-<release>--<site>.<history domain>`, opened from History in the dashboard by a single-use grant, for signed-in admins only. The domain is `FOLIWAKE_HISTORY_DOMAIN`, else `addresses.historyDomain` of the configuration, else `history.<FOLIWAKE_DOMAIN>` (`history.localhost` on a local install); links keep the public origin's port.

- the Drupal editor integration (src/integration/, started by src/server/one-port/integration.ts) when `/data/foliwake.connections.json` exists: the review host (`FOLIWAKE_REVIEW_HOST`, default `review.<FOLIWAKE_DOMAIN>`) is handed to it whole (Drupal's API, review pages, their media). Read at start; restart after changing the file.

- with `foliwake docker install --cache varnish`, the multi-site VCL of the instance's Varnish (src/server/one-port/varnish-vcl.ts): written to `FOLIWAKE_CACHE_VCL_OUTPUT` (the shared `/varnish` volume; the image creates `/varnish` for its user) at start and when sites change; the Varnish container (`config/docker/compose.varnish.yaml` of `@foliwake/cli`) reloads it. `FOLIWAKE_CACHE_SLICE_STORAGE` adds the rules for slices of large indexed files; that compose file starts Varnish without such a storage.

The dashboard, the API and the history also bind a free loopback port each, unused from outside. Each part keeps its own checks (Host, session, CSRF, the preview credential).

**Preview access.** A browser on a preview host without credentials is sent to `<public origin>/_foliwake/preview`, which accepts only this server's preview origins (scheme, public port, a host the preview listener routes), checks the dashboard session and the account's access to that site's organisation, then returns with a one-use ticket (60 s, bound to that exact origin) that becomes a host-only cookie (12 h). Tickets and cookies are signed with a per-process key for one purpose each. Requests with the cookie get the site's preview credential added, also when they carry an outer proxy's own HTTP Basic credential (any user but `preview`, which the origin never accepts): the cookie replaces it, and without the cookie a browser goes through the hand-over. So a proxy needs only the generic rules (`*.<live domain>` → cache or instance, `*.<preview domain>` → instance), never a site's token. Scripts keep using HTTP Basic `preview:<token>`.

**First start** (every start, idempotent, serialised by an OS lock on `/data/.first-start.lock`; every generated file is written to a temporary file and renamed): `/data` made 0700; `/data/foliwake.env` (0600) with a generated `FOLIWAKE_PREVIEW_SECRET` (an explicit one must have at least 32 characters); the sign-in secret in `/data/.foliwake.config.json.auth/secret` (`src/auth/secret-file.ts`: a complete file linked into place, so concurrent starts agree and an interrupted one leaves no truncated secret); the server configuration in **server mode** (`"siteStore": {"kind": "sqlite"}`, managed addresses, no `sites` in the file) with sites.create's `provisioning` template (`sites/`, `state/`, storage from `FOLIWAKE_STORAGE_*`, `previewTokenEnv: "{SITE}__PREVIEW_TOKEN"`), written once and checked by loading it; the owner account (`FOLIWAKE_OWNER_EMAIL`, required at the first start) and a fresh one-time link at every start until the owner has signed in once.

**Preview tokens.** A site whose `previewTokenEnv` is its own `<SITE>__PREVIEW_TOKEN` gets HMAC(`FOLIWAKE_PREVIEW_SECRET`, site) unless the environment sets it: no two sites share a token. Rotation: a new `FOLIWAKE_PREVIEW_SECRET` and a restart (explicit `<SITE>__PREVIEW_TOKEN` values are never re-derived). The owner's sign-in links in the log grant owner access for 15 minutes until used: keep the log private. Which site a preview host belongs to is the preview listener's own routing (`siteOf`), so the gate and the origin never disagree.

**Storage.** By default each site is a folder of the engine's filesystem store under `/data/storage/<bucket>` (`file:///data/storage` endpoint; one SQLite database per site; a data file over 4 MiB is kept there in checked 4 MiB pieces, and the first such file upgrades that database so that an older engine refuses to open it). It is single-machine storage: no NFS/SMB. For S3/R2/MinIO set `FOLIWAKE_STORAGE_ENDPOINT` and the key variables. The first start writes the endpoint, the bucket, the region and the names of the key variables (never the key) to `provisioning.storage` of the configuration. A later start with a `FOLIWAKE_STORAGE_*` setting (endpoint, bucket, region, create-buckets) that differs from the file puts the environment's storage into the file and logs which fields changed (`applyStorageSettings`, `src/server/one-port/first-start.ts`): sites created from then on use it. Existing sites keep their endpoint, bucket and region. The key is not part of that: a site stores the names of the key variables, so existing S3 sites also use the current `FOLIWAKE_STORAGE_ACCESS_KEY_ID` and `FOLIWAKE_STORAGE_SECRET_ACCESS_KEY`, and a replaced key must still open their buckets. When the engine refuses the new storage, the file is put back and the start fails. With none of these settings set, the file's storage stays.

With `foliwake docker`, the `FOLIWAKE_STORAGE_*` lines belong inside the block of the instance's `.env` that is marked `managed by foliwake docker`: `foliwake docker install --storage s3` writes them there. A line outside the block that sets one of them makes every command that reads the file (`foliwake docker configure`, `update` and `status`, and `backup` and `restore` when the instance has no server container) refuse it, with the line's number; `start`, `stop`, `restart`, `logs`, `link` and `exec` do not read it. `foliwake docker configure` has no storage flags yet, so to change the storage of an installed instance, edit or add these lines between the two markers, each as `NAME=value`, or as `NAME='value'` when the value has characters such as `{`, `}`, `$` or a space (the default bucket name is `'foliwake-{org}-{site}'`), and run `foliwake docker update`, which recreates the container; `restart` does not read the file again.

## Redirects

The server checks its own hosts automatically. Set `FOLIWAKE_REDIRECT_ORIGINS` in the container environment
only to include additional listeners such as Workers or reserves. Compose passes it through. See the
[setup example](../../website/guide/redirects.md#delivery-setup) and
[probe contract](../../docs/contracts/redirects.md).

## Build and smoke test

```sh
docker build -f deploy/docker/Dockerfile -t foliwake:test .
pnpm build && node deploy/docker/smoke-test.mjs foliwake:test 18480
```

The build needs BuildKit (`docker buildx build`, the default builder of Docker 23 and later and of Docker Desktop): the runtime stage runs `check-engine-files.mjs` with `RUN --mount=type=bind`. That step fails the build when a file a code release takes from the engine (`site-kit/`: the block kit, lit-html) is not in the image. With the legacy builder, set `DOCKER_BUILDKIT=1`.

The smoke test starts a container on `127.0.0.1:18480`, signs in with the logged link, runs `foliwake login` from this checkout (isolated `FOLIWAKE_CONFIG_DIR`, file token store), runs `foliwake create mytest --create-site` from this checkout (sites.create on the container: a folder of the default storage, release 1 from the commit), previews and publishes its pages with `foliwake preview` and `foliwake publish --yes` from the project folder, checks `mytest.live.localhost:18480` and the preview hand-over, restarts the container and checks again, then removes the container and its volume.

A release also tries its image with the newest published command line. The image must be in a registry:

```sh
FOLIWAKE_SMOKE_CLI=<folder>/node_modules/@foliwake/cli/dist/bin.js \
  node deploy/docker/published-cli-test.mjs ghcr.io/foliwake/foliwake@sha256:…
```

It installs an instance with `foliwake docker install`, runs `foliwake page check` on a new project, creates, previews
and publishes a site, and removes the instance with its data.

## Which build an image is

`/app/version.json` and the labels `dev.foliwake.engine.*` name the kind of build, its commit, its position on `main`
and its release. The official workflow finds them (`tools/engine-identity.mjs`) and gives them as the build arguments
`ENGINE_*`. Without these arguments an image is a "development build" and has no commit and no position.

They are what the builder says, not a proof. Anybody can build an image with the same values, and an image made `FROM`
an official one inherits them. Only the registry and the digest say where an image comes from.

`:main` follows the newest commit of `main`, and `:X.Y.Z`, `:X.Y` and `:latest` come only from a release. That holds for
the present workflows; how older definitions of them are turned off is in [RELEASING.md](../../RELEASING.md#setup).

## Pulling the private image

```sh
docker login ghcr.io -u <GitHub user>    # a classic personal access token with read:packages only
docker pull ghcr.io/foliwake/foliwake:main
```

`foliwake docker install` and `update` pull with the Docker CLI's own sign-in; on "denied" they say to run `docker login ghcr.io` and never ask for a token themselves. A failed pull stops them. An image built on this engine is used only when asked: `foliwake docker install --image foliwake:test --pull missing` (`update` cannot check such an image against a registry and fails; `update --image <id> --pull missing` pins a local build, e.g. to roll back).

`foliwake docker` against a real engine (opt-in; any Foliwake server image on this engine):

```sh
FOLIWAKE_DOCKER_IT_IMAGE=foliwake:test node --test test/docker/docker-integration.test.js
FOLIWAKE_DOCKER_IT_IMAGE=foliwake:test node --test test/docker/instance-backup-it.test.js   # a lost instance from one archive
```
