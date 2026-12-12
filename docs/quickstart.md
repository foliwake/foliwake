# Quickstart: your own site

This guide creates a separate site outside the Foliwake checkout: Markdown in one folder, JS/CSS in its own Git repository, both bound to the tool by one configuration file. Every step was run from scratch on 2026-10-18 and then followed literally by a second, independent run (macOS, Node 22.14, SeaweedFS 4.48, Varnish 9.0.4).

## 0. Requirements and the tool

Node.js ≥ 22.22 (Chokidar 6, used by `dev --watch`, requires it), pnpm, Docker, Git. Google Chrome only for the browser tests.

```bash
git clone git@github.com:foliwake/foliwake.git foliwake
cd foliwake
pnpm install
pnpm build             # compile the engine (TypeScript → dist/); pnpm foliwake … also does it when sources changed
pnpm store:up          # local S3-compatible store (SeaweedFS) on 127.0.0.1:8333
```

`pnpm install` also installs the content-source connectors shipped with the engine — Drupal, Google Docs and Git Markdown, pnpm workspace packages under `plugins/` — and the engine's default `foliwake.plugins.json` selects them: `pnpm foliwake source plugins` lists them with the bundled local Markdown (4 installed, no problems). This guide uses only local Markdown. To choose connectors yourself, point `FOLIWAKE_PLUGINS` at your own registry file; it **replaces** the default list (`{"shipped": "drupal"}` selects a shipped connector, `{"package": "<name>"}` a package installed next to that file, `{"version": 1, "plugins": []}` none). Details: [plugin contract §2.1](contracts/content-source-plugins.md#21-deployment-registry-foliwakepluginsjson).

The engine is TypeScript compiled to `dist/`. `pnpm foliwake …` builds it first when the sources changed; `node src/cli/foliwake.js …` (or `node dist/cli/main.js …` in a runtime copy without sources) refuses to run a stale or missing build and says to run `pnpm build`. Your site's own `components/`, `scripts/` and `styles/` stay plain JavaScript and CSS — no build step for them.

All `pnpm foliwake …` commands below run **inside the Foliwake checkout**. They find your site through `--config <file>` or the `FOLIWAKE_CONFIG` environment variable, so the current directory does not matter; without either, a command that acts on a site stops with `CONFIG_REQUIRED`. Each command starts with `ExperimentalWarning: SQLite is an experimental feature`; on Node 22 this is expected and harmless (`NODE_NO_WARNINGS=1` hides it).

## 1. Lay out the site

```text
my-site/
  foliwake.config.json     binds everything below (step 2)
  content/                 Markdown pages and their images; the author's working folder
    index.md
    notes.md
    images/road.jpg
  frontend/                its own Git repository: the site's JS/CSS
    components/components.json
    components/<name>/<name>.css, <name>.js
    scripts/components.js
    styles/styles.css
  .foliwake/               workflow state, created by the tool (stateDir)
```

Start the frontend from the Foliwake defaults and commit it — code is released only from commits:

```bash
mkdir -p ~/my-site/content/images ~/my-site/frontend
cp -R components scripts styles ~/my-site/frontend/     # from the Foliwake checkout
cp content/images/road.jpg ~/my-site/content/images/
git -C ~/my-site/frontend init -b main
git -C ~/my-site/frontend add -A
git -C ~/my-site/frontend commit -m "Frontend"
```

The content folder needs no Git. Two pages — `~/my-site/content/index.md`:

```markdown
---
id: home
path: /
title: My site
---

# My site

Hello from my own site. Read the [notes](/notes).
```

`~/my-site/content/notes.md`:

````markdown
---
id: notes
path: /notes
title: Notes
---

# Notes

```component
name: accordion
items:
  - title: What is this?
    answer: A page written in Markdown.
```
````

`id` is the page's stable name in commands; `path` is its URL. Components and their fields: [content and components contract](contracts/content-components.md).

## 2. Bind it with a configuration file

`~/my-site/foliwake.config.json` is the only way to name a site (relative paths resolve against this file). Write it by hand as below, or let the dashboard write it: `pnpm foliwake admin --config ~/my-site/foliwake.config.json --create`, then **Add site**. The Docker image (`foliwake server`) writes its own in `/data`.

```json
{
  "version": 1,
  "listeners": { "livePort": 8080, "previewPort": 8081 },
  "sites": [
    {
      "id": "mysite",
      "code": { "root": "./frontend", "repository": null },
      "sources": [{ "id": "content", "plugin": "local-markdown", "owns": ["/"], "settings": { "root": "./content" } }],
      "storage": { "endpoint": "http://127.0.0.1:8333", "bucket": "mysite" },
      "stateDir": "./.foliwake",
      "liveHosts": ["mysite.localhost"],
      "previewBaseHost": "preview.mysite.localhost"
    }
  ]
}
```

- `code.repository`: `null` binds a local-only checkout by its path. With a remote, write its URL (`"https://github.com/me/my-site-frontend"`); the checkout's `origin` must then match before code is captured.
- `storage`: one bucket per site; only release 1 (the first `code prepare`) creates it (a typo makes other commands report `Bucket … does not exist` instead of creating an empty one). Keys come from environment variables named by `accessKeyEnv`/`secretKeyEnv`; a named variable that is not set stops the command (no other keys are used in its place). Without these fields the local SeaweedFS test keys are used. Never put keys in the file.
- `listeners`: change the ports if 8080/8081 are taken.
- Optional per site: `org` (the organisation the site belongs to; without it, the default one), `previewTokenEnv` (preview password, required beyond loopback), `cache.purgeTokenEnv`. A site purging more than one cache lists them in `cache.providers` instead ([contract §8.6.5](contracts/releases-delivery.md)). An app that caches the site's pages itself (`@foliwake/next`) is told after the caches by an `app` entry there: `{"provider": "app", "id": "my-app", "url": "https://my.app/api/webhooks/foliwake", "secretEnv": "MYSITE__APP_HOOK_SECRET"}`, the secret stored with `foliwake credential set MYSITE__APP_HOOK_SECRET` ([contract §8.7](contracts/releases-delivery.md)).
- Optional per site: `media`, who resizes images. Absent (or `{"resize": "engine"}`): Foliwake stores every image at its original width and at those of 480, 960 and 1600 px that are smaller (a GIF at its original width only), which needs no image CDN (Docker with S3 and Varnish). `{"resize": "cdn", "cdnBase": "https://media.example.com"}`: a CDN (Cloudflare Images on that host) resizes; Foliwake still strips metadata and checks each image, but stores it once, at its original width, and live pages list `<cdnBase>/cdn-cgi/image/width=<w>,format=auto,quality=80,metadata=none/media/<hash>.<ext>` in `srcset` at the same widths, with `src` the stored file. `cdnBase` is an `https://` host name only (no port, IP address, path, query or fragment); it must serve this site's published `/media/<hash>.<ext>` files. Each such entry records the origin as `metadata.image_cdn`; preview pages serve exactly those generated `srcset` URLs as Foliwake's own `/media/…` file, because a preview image is not on the media host until it is published (other text and links are never changed). A change applies to pages prepared afterwards; published pages keep their image addresses until they are previewed and published again ([content contract §4.2](contracts/content-components.md)). `media.loading`: `"lazy"` (default) marks images after a page's first section `loading="lazy" decoding="async"`; `"eager"` writes no loading attributes (for hosts that need every image at once).

```bash
export FOLIWAKE_CONFIG=~/my-site/foliwake.config.json
pnpm foliwake site list     # hosts, repository, binding "none (bucket not created yet)"
pnpm foliwake page check         # validates every page and components.json; exit 1 on errors
```

A mistake gives file, line, column and a fix, for example `notes.md:13:5 error COMPONENT_FIELD_UNKNOWN … Allowed item fields: title, answer.` A file inside `code.root` is named from there; one in a content folder outside it, as here, from that folder.

## 3. Write locally

```bash
pnpm foliwake dev           # http://127.0.0.1:3000 — working files, refresh to see edits (--port <n> if 3000 is taken)
pnpm foliwake dev --watch   # the same, and open pages reload by themselves after a save
```

No build step. Edit Markdown, images, JS or CSS and refresh. Diagnostics: `http://127.0.0.1:3000/_dev/diagnostics`.

With `--watch`, `components/`, `scripts/` and `styles/` under `code.root` and the local Markdown folder are watched; a burst of saves gives one full page reload (no hot module replacement). A broken file — invalid `components/components.json`, a JavaScript syntax error, a content error, or a script that fails in the browser — is shown in an overlay at the bottom of the page and in the terminal, with the file, the line and how to fix it; once you save the fix the page reloads and the overlay is gone. Only local files are watched: nothing is polled from the store, preview or live. On macOS code changes are found by polling file stats every second; elsewhere by native file-system events. If saves are not picked up (network folder, Docker bind mount), start with `--watch-polling` or set `FOLIWAKE_WATCH_POLLING=1` (`--no-watch-polling` / `FOLIWAKE_WATCH_POLLING=0` force native events). The flag beats `FOLIWAKE_WATCH_POLLING`, which beats Chokidar's `CHOKIDAR_USEPOLLING`, which beats the platform default; the terminal names the setting that decided. With a remote content source, dev serves the snapshot selected when it started (restart after `foliwake source sync`); with several sources, the content is a copy pinned at start (restart to pick up content edits) — code edits still reload.

Frontend work against a deployed site's content (no local content needed): in the frontend checkout with a `foliwake.remote.json`, `foliwake dev --remote --watch` serves the preview's pages and images with your local `components/`, `scripts/` and `styles/`; `--remote live` uses live. The password comes from the environment variable the file names. See the README, "Remote content".

## 4. Create, preview, publish

Without a cache (no purge token configured) a publication needs no cache refresh: it is done at once and prints `No cache is configured: nothing to refresh.` "No purge token" is decided per site: neither `cache.purgeTokenEnv` nor the token file `pnpm cache:up` generates in the site's state folder (`cache/purge-token`). It applies even when the project has a shared `cache.url`: such a site's cached pages are then never purged, and visitors may see the previous version until the cached copy expires (see step 10; the dashboard warns about it on Pages and in Settings › Delivery & cache). With a cache, `--wait` waits for the final cache refresh (15 s after the commit by default; `FOLIWAKE_SETTLE_DELAY_MS` changes it, see step 10).

```bash
pnpm foliwake code prepare --wait        # once: release 1 of the site (code from the last frontend commit, no pages)
pnpm foliwake page changes --changed           # what differs from live
pnpm foliwake preview                    # all valid drafts to the protected preview
pnpm foliwake publish home notes --wait  # only these pages go live
pnpm foliwake serve all                  # in another terminal, with the same FOLIWAKE_CONFIG (or --config)
pnpm foliwake site status
```

Open `http://mysite.localhost:8080/` (live) and `http://preview.mysite.localhost:8081/` (preview). Browsers resolve `*.localhost` to your machine; other names need hosts-file entries. Only selected pages change; other edited pages stay drafts. On loopback the preview opens without a password; beyond loopback it needs HTTPS and `previewTokenEnv`. Without a password, `dev` answers only loopback host names (`127.0.0.1`, `localhost`, `*.localhost`; others get `421`), so a web page cannot read drafts through DNS rebinding.

## 5. Change JS/CSS

Note the current code first: `pnpm foliwake site status --json` → `live.code_release` (earlier ones are listed under `history`).

```bash
echo 'h1 { color: rebeccapurple; }' >> ~/my-site/frontend/styles/styles.css
pnpm foliwake code prepare               # refused: CODE_INPUTS_DIRTY — commit first
git -C ~/my-site/frontend commit -am "Purple headings"
pnpm foliwake code prepare               # prints cd_<id>; live is unchanged
pnpm foliwake migration prepare <cd_id>  # every live page rebuilt with it in preview; live unchanged
pnpm foliwake migration commit --expect <sr_id>@<cd_id>   # code and pages live as one release
pnpm foliwake release rollback          # one step back: shows what changes, then asks
```

`code release <cd_id> --latest-live` switches code alone and keeps the live content (and `code rollback` goes back the same way). To try code on a branch first:

```bash
pnpm foliwake branch bootstrap           # once: default-branch preview = live code
git -C ~/my-site/frontend switch -c feature/green   # edit, commit, switch back
pnpm foliwake branch update feature/green --rev feature/green --expect none   # none: the branch had no preview
```

The command prints the branch preview URLs: the readable `http://feature-green.preview.mysite.localhost:8081/` (when no other branch owns that name) and the canonical `http://feature-green--<hash>.preview.mysite.localhost:8081/`. The branch shows the content of the current preview (the last `foliwake preview`) with its own code; run `preview` again to refresh that content. Live is unchanged.

## 6. Undo

```bash
pnpm foliwake release rollback          # the release live before the latest change is live again, as a new release
pnpm foliwake release rollback <sr_id> --expect <live sr_id>   # or name an earlier release
pnpm foliwake page unpublish notes --expect <live sr_id>   # /notes answers 404; the Markdown file stays
```

`release rollback` without a release works like **Undo** in the dashboard: it lists each page that changes and
whether the code does, and asks before it acts (in scripts: `--yes`; `--json` alone only prints the plan). Run it
again to undo the rollback. It needs `@foliwake/cli` newer than 0.13.0; with 0.13.0, name the release:
`site status --json` shows the one before live as `live.parent`.

Release IDs (`sr_…`) are printed by every publish and listed by `site status --json`. A full rollback restores that release's content **and** code. Working files are never changed by rollback.

## 7. A second site

Create `second/content` (pages) and `second/frontend` (its own Git repository with a commit) as in step 1, then add an entry with its own bucket, state directory and hosts:

```json
{
  "id": "second",
  "code": { "root": "./second/frontend", "repository": null },
  "sources": [{ "id": "content", "plugin": "local-markdown", "owns": ["/"], "settings": { "root": "./second/content" } }],
  "storage": { "endpoint": "http://127.0.0.1:8333", "bucket": "second" },
  "stateDir": "./.foliwake-second",
  "liveHosts": ["second.localhost"],
  "previewBaseHost": "preview.second.localhost"
}
```

```bash
pnpm foliwake code prepare --site second --wait
pnpm foliwake publish home --site second --wait
pnpm foliwake preview --site second       # until then preview.second.localhost answers 404
```

From now on every site command needs `--site mysite` or `--site second` (otherwise: "2 sites are configured; choose one with --site"); `site list` does not. **Restart `serve all`** after changing the configuration; then one process serves both and the Host name selects the site. The file is validated as a whole: shared buckets, state directories or hosts are refused before anything is written. Publishing, previews, code and cache purges of one site never touch the other.

## 8. Move an older installation that had no configuration file

Earlier versions could run without a configuration file (content in the checkout's `content/`, state in `.foliwake/` or `FOLIWAKE_STATE_DIR`, bucket from `FOLIWAKE_S3_BUCKET`, default `foliwake`). This version cannot: write a configuration whose `storage.bucket` and `stateDir` name the existing ones and whose `code.root` is the folder the code came from (the Foliwake checkout itself, with its `origin` URL as `repository`, or `null`), then

```bash
pnpm foliwake site adopt --site <id>     # validates history, records the binding, publishes nothing
```

Refs, releases, pending jobs and provenance are kept. Older code releases whose repository was never recorded are listed as `Unknown sourceRepository … (recorded as unknown, not invented)`.

## 9. Backup, lost state and rescans

- **The bucket is the source of truth.** Live and preview are served from it alone; the state directory only holds workflow state (pending jobs, history, caches).
- **Backup** = a copy of the bucket (for disaster recovery) plus, optionally, a copy of `stateDir` while no command runs.
- **Lost state directory** (new machine, deleted folder): commands that change the site refuse with `SITE_NOT_ADOPTED … Nothing was changed.` (read-only `site status`/`page changes` still work but cannot show pending work). Then:

  ```bash
  pnpm foliwake site adopt --site mysite
  pnpm foliwake operation recover --site mysite --wait   # purges all HTML once because this history is unexplained
  ```

  Without a cache configured, that purge-all is kept (it exits 3 at once, and `site status` shows it pending) and runs once a cache is configured: Foliwake cannot know whether that history was published with a cache. Running `operation recover` again does not add another one.

- **Older backup of the same site's state directory**: nothing is refused (the binding still matches). Run `pnpm foliwake operation recover --site mysite --wait`; it purges all HTML once for releases the backup does not know (kept until a cache is configured, as above).
- **Before upgrading Foliwake.** A new version can migrate the state database when it first opens it; the cache-refresh fix, for example, adds columns and a `not_required` refresh state. Back up first:
  1. Stop everything that changes the site: `admin`, scheduled `operation recover`, other terminals. `serve` may keep running because it never opens the state database. Note what `site status` shows under `Pending`; pending refreshes are carried over to the new version. The older version did not record whether a cache was configured, so the new one treats every refresh it left pending as a cache's refresh: with a cache configured, `operation recover --wait` purges each one once (its own pages only); with no cache configured, they are kept and reported (`operation recover --wait` exits 3) until a cache is configured. Running `operation recover --wait` with the older version before upgrading drains them.
  2. Copy the state database consistently, never with `cp` while a command may run:

     ```bash
     sqlite3 <stateDir>/publisher.sqlite ".backup <backup>/publisher.sqlite"
     sqlite3 <backup>/publisher.sqlite "PRAGMA integrity_check"    # ok
     ```

  3. Copy the rest of `stateDir` (`site-binding.json`, `sources/`). With a Git source, also back up the host ledger `hosts.db` in `FOLIWAKE_HOST_LEDGER_DIR` with the same `.backup`. On macOS it defaults to `~/Library/Application Support/foliwake`.
  4. In the bucket, releases, code, media and blobs are immutable and never rewritten. A key listing with ETags is enough to show later that none changed. Copy the mutable keys byte for byte: `refs/live.json`, `refs/preview.json`, `branches/…`, and the create-only `site.json`. A full bucket copy is still the disaster-recovery backup.
  5. Upgrade, then run `site status`. This applies the migration; running it again changes nothing. Then run `operation recover --wait`.
- **Going back to an older version: restore the pre-upgrade backup.** Do not run the older version on the upgraded database.
  - **Why.** The older version does not refuse an upgraded database (`site status` works), but it does not understand it:
    - without a purge token, it acknowledges refreshes that were kept for a removed cache without purging them;
    - it sends refreshes recorded before a cache existed to that cache;
    - it writes no purge audit;
    - when it reads the refresh rows of an operation resolved as `not_required`, it fails with `invalidations row is malformed`.
  - **Restore.**
    1. Stop the writers.
    2. Replace `<stateDir>/publisher.sqlite` with the backup, and delete any `publisher.sqlite-wal`/`-shm` next to it.
    3. Put `site-binding.json` and `sources/` back from the backup.
    4. Then choose one:
       - **(a) Keep live as it is.** Run `operation recover --wait` with the older version. As above, it purges all HTML once for releases the backup does not know, and it re-runs the refreshes that were pending at backup time.
       - **(b) Restore the saved `refs/live.json` and `refs/preview.json` too.** This is itself a rollback of every publication made since the upgrade. Purge all HTML on the cache afterwards.
  - **Lost either way:**
    - the history of operations made with the new version;
    - their purge audit;
    - refreshes they left pending. A cache may serve those pages until its TTL runs out.

    With (b), their releases stay in the bucket as unreferenced objects. Purges that were already sent cannot be undone.
  - **Verify.** `PRAGMA integrity_check` returns `ok`, and `site status` shows the expected live release and pending count.
- **One command at a time per site**: a second command that changes the same site (another terminal, `operation recover` during `publish`) waits up to 60 s for the first, then stops with `STATE_LOCKED … Nothing was changed.` A lock left by a crashed or killed process on this machine is taken over automatically (also when its process ID was reused). One recorded under another host name (for example after the machine was renamed) is reported and never taken over: when you are sure that process is gone, run `pnpm foliwake operation recover --site <id> --break-lock --wait`. `FOLIWAKE_LOCK_WAIT_MS` changes the wait. `site status` never waits.
- **Interrupted command** (crash, Ctrl+C, store down): run `pnpm foliwake operation recover --site <id> --wait`. Live either has the new release or the old one, never a mix.
- **Rescans**: `dev` watches files and also rescans every 30 s (`FOLIWAKE_RESCAN_INTERVAL_MS`), so changes are picked up even where file events are lost.

## 10. Local cache and its limits

```bash
pnpm cache:up -- --config ~/my-site/foliwake.config.json   # Varnish on http://127.0.0.1:8090 for all sites
pnpm cache:down
```

The rendered Varnish configuration is written to the Foliwake checkout's git-ignored `.foliwake/cache/default.vcl`; `cache:down` stops the container. The purge-token files are readable by you only (0600); the VCL is replaced atomically inside a directory only you can open (0700) and stays readable for the Varnish container. Through the cache use `http://mysite.localhost:8090/`. Publishing purges the changed pages twice (immediately and after `FOLIWAKE_SETTLE_DELAY_MS`, default 15 s); code promotion and rollback purge all HTML of that site. Limits:

- HTML is cached for at most 300 s, 404 pages for 60 s; code and image files are immutable and cached for a year.
- Stale pages are served only while the origin is down (up to 24 h).
- A failed purge is retried durably; `site status` shows it as pending until `operation recover --wait` finishes it (a publication only waits for its own refresh). `operation recover` reports how many refreshes it ran and how many are still pending.
- Publications made before the cache was configured are never purged on it later (also after a crash: whether a cache was configured is recorded before the publication goes live). The exception is refreshes left pending by a version before this rule existed: they are purged once (see step 9, "Before upgrading"); refreshes recorded for the cache are kept (not dropped) if you remove the cache from the configuration, and run when it is configured again. A site that names `cache.purgeTokenEnv` needs that variable set: otherwise its purges fail with that reason and stay pending.
- A site with neither `cache.purgeTokenEnv` nor a generated token file in its state folder is not purged at all: its publications are recorded as needing no refresh (`not_required`) although the cache serves its pages. Name a purge token variable on the site (dashboard: Settings › Addresses › Cache purge, or the Storage group of Add site), or run `cache:up` again after adding the site (it generates the file), then restart `cache:up` and `serve`.
- Every acknowledged purge is recorded in the state database's `purge_log` (pages, phase, operation, cache address; never the token).
- Preview is never cached. Restart `cache:up` and `serve` after configuration changes.

### Cloudflare

A site whose live origin is the Cloudflare Worker purges that cache by tag: `"cache": {"provider": "cloudflare", "zoneIdEnv": "MYSITE_CF_ZONE_ID", "purgeTokenEnv": "MYSITE_CF_PURGE_TOKEN", "plan": "pro"}`, or a `cloudflare` entry in `cache.providers` next to `varnish` when both are purged. The token needs Zone › Cache Purge › Purge (and Zone › Zone › Read for the check below) on that zone. `plan` paces purges to the plan's rate limit; without it, purges follow the Free plan's lower limit.

The dashboard's Settings › Delivery & cache shows, per site, which caches it purges and, for Cloudflare, the two variable names with set or missing (never their values) and the plan, as "configured, not verified". **Check** verifies them read-only with two requests: `GET /user/tokens/verify` (the token is active) and `GET /zones/{zone_id}` (the token can read the zone; its name, status and plan). It reports a bad token, an unknown zone, a missing permission, a rate limit or a network failure in plain words, warns when `plan` is above the zone's plan, and never purges. Cloudflare does not tell an API token's purge permission, so a passed check does not prove that purges will be accepted; the first publication does. Results are reused for 10 s per site. Fastly and Akamai have no adapter yet.

## Next

- Commands: `pnpm foliwake --help`, `pnpm foliwake <command> --help`.
- Rules for content and components: [contracts/content-components.md](contracts/content-components.md).
- Release and delivery guarantees: [contracts/releases-delivery.md](contracts/releases-delivery.md).
