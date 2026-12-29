# Troubleshooting

**A page fails validation.** Run `foliwake dev` and open `http://127.0.0.1:3000/_dev/diagnostics`: each problem has a file, line, column and, when there is one, a fix. `foliwake page check` prints them too, but in a folder linked to a site it checks the pages on the server, not your files. Check front matter, component field names and local image paths.

**The content folder of a source is missing (`SOURCE_FOLDER_MISSING`).** The folder of the named `local-markdown`
source, or a part of it, does not exist, is a file, or cannot be read. `foliwake dev`, `page check`, `page changes`,
`preview` and `publish` stop with this error; no preview or publication is made without the pages of the source, so
the earlier preview and the live site stay as they were. Create the folder, correct `settings.root`
of the source (a relative path starts at the folder of the configuration file), or let the account that runs the
command read it. An empty folder is fine: it is a source without pages yet.

- `source mappings check` without `--source` looks only at the sources that have `mappings`.
- With `--content`, where a command accepts it, that folder is read in place of the sources, and theirs are not
  checked.
- `dev` checks when it starts. What it does when a folder goes later is in the
  [limitations](/reference/limitations#missing-source-folders).
- When the folder of a site with one source, or a part of it, goes or cannot be read while a preview or a publication
  copies it, the operation fails with `PUBLISH_CONTENT_MISSING`. The earlier preview and the live site stay here too.

**The store cannot be reached.** Check the configured `storage.endpoint` and credentials (in an engine checkout, `pnpm store:up` starts the local storage). `foliwake site create` creates a missing bucket when the server may; for a site configured by hand, the first `code prepare` does. No other command creates one. Run `foliwake site list` to inspect the configured binding without publishing.

**A code release is refused because inputs are dirty.** Commit changes in the site's frontend Git repository, then run `foliwake code prepare` again. This check is separate from editing Markdown drafts.

**A new site has no release yet (`SITE_NO_RELEASE`).** A site created without its code (`site create --no-code`, or a
project whose Git history was too large to send) has nothing to show pages with. Run `foliwake preview` in the project
folder linked to the site: it sends the code of the last commit, the server makes release 1 from it (the code and no
pages, so nothing is published), and the pages go to the preview. Where the server itself has the code, `foliwake code
prepare` makes release 1 as well.

**Preview is unavailable from another machine.** Beyond loopback, preview requires HTTPS and a preview token. Keep both draft pages and draft media behind that protection. See [configuration and storage](/guide/configuration-storage).

**An operation was interrupted.** Press [**Finish it**](/guide/preview-publish#finish-what-stopped-halfway) where the dashboard says so, or, for the same site, run `foliwake operation recover --wait`, then inspect `foliwake site status`. If the state directory was lost or restored from an older backup, see [cache work after a state restore](#cache-work-after-a-state-restore). Keep current backups of both state and bucket.

**Changes do not appear live.** `dev` shows working files, `preview` shows saved drafts, and live shows selected published pages. Check the chosen page ID with `foliwake page changes --changed`, then publish it explicitly. If a cache is in use, `--wait` waits within a bounded timeout. A successful publication with cache refresh pending is already committed; use **Finish it** or `operation recover --wait` to retry the remaining cache work. Exit code 3 from recovery means work is still pending.

## Cache work after a state restore

**“Kept pending”, but this site has no cache.** These jobs may have been recorded for an earlier cache, or recovery may lack enough history to prove that no cache was used. They remain pending deliberately. `operation recover --wait` returns promptly with exit code **3**; this does not undo a committed publication. There is no retirement command yet. If the site will never use a cache, retain the jobs until an explicit retirement procedure is available.

**The state database was lost or restored from an older backup.** Recovery compares its records with committed releases in storage. For unexplained history it records an all-HTML refresh, including the immediate and delayed final phases. With no cache, both remain pending. Repeated recovery does not duplicate the operation. After configuring the site's cache and credentials, run recovery again and check that pending work reaches zero:

```bash
foliwake operation recover --site mysite --wait
foliwake site status --site mysite --json
```

A successful purge request can still take time to affect cached visitors. Verify the page through the cache as well as directly at the origin. An all-HTML refresh can evict unrelated pages: that is intentional when the missing history prevents a narrower reconstruction.

**Before upgrading a state database.** Stop every Foliwake command and service, then take a consistent backup of the state directory, not a plain copy of a SQLite file while writers are active. This migration changes persistent state. Downgrading requires restoring the pre-upgrade backup; the older engine does not reliably refuse the newer state format. Preserve the bucket's release history as well.
