# Content sources

A site reads its pages from one or more content sources. Each source is one entry in the site's `sources` list.
It names a connector (`plugin`), the URL paths it owns (`owns`), the connector's `settings`, and the names of its
credentials (`credentials`). Secrets never go into the configuration itself: the server looks each name
up in its environment, then among the values its owner stored with `foliwake credential set` (see
[credentials](#credentials)).

Each page belongs to exactly one source. The `owns` paths of two sources must not overlap. A path such as `/docs`
owns that page and every page below it; `"=/"` owns only the home page.

### A second source beside the project's pages {#second-source}

A site made with `foliwake create` has one source, `content` (the pages of the project's `content/` folder), and it
owns the whole site, `/`. Before another source can own `/docs`, narrow `content` to the paths its own pages use.
`foliwake source add` refuses the new source until then and says so:

```text
sources.demo.owns: sources "content" (/) and "demo" (/demo) both own the same pages; "content" owns the whole site
("/"), so narrow it first (e.g. "=/" plus explicit prefixes)
```

`foliwake source list --site my-site` shows the sources in order (`content` is `sources.0`). The sample site of
`foliwake create` has only the home page, so `"=/"` is enough; add a prefix for every other path your pages use:

```sh
foliwake site set --site my-site sources.0.owns '["=/"]'                 # the home page only
foliwake site set --site my-site sources.0.owns '["=/", "/blog"]'        # the home page and /blog/…
```

After that, a page in `content/` outside these paths makes `foliwake preview` fail with `SOURCE_PATH_NOT_OWNED`.
The [Git guide](/guide/connect-git#try-it-on-the-quickstart-site) walks through the whole example.

## Available connectors

| Connector (`plugin`) | Display name | Reads | Status |
| --- | --- | --- | --- |
| `local-markdown` | Local Markdown | Markdown and images in a folder on the server or your computer | Built in, always on |
| `git-markdown` | Git repository (Markdown) | Markdown and images from one branch of a GitHub or GitLab repository | On by default |
| `google-drive-markdown` | Google Drive folder (Markdown) | Markdown files and images in a Google Drive folder | On by default |
| `google-docs` | Google Docs | Explicitly mapped Google Docs documents and their images | On by default |
| `drupal` | Drupal (articles) | Published Drupal article nodes, with images | On by default |

"On by default" means the engine's default plugin list selects the connector. An operator can still turn a
connector off with an explicit plugin list file (`FOLIWAKE_PLUGINS`) that leaves it out.

**Bring your own source.** A source of your own is a connector too: a package that follows the
[content-source plugin contract](https://github.com/foliwake/foliwake/blob/main/docs/contracts/content-source-plugins.md),
installed next to the plugin list file and named there as `{"package": "<name>"}`. The connectors above are built
the same way (`plugins/` in the repository).

A connector that does not ship with the engine is code that runs inside the engine process, with no isolation: it
can read every site's credentials and the installation's secrets. Add only plugins you have reviewed to the plugin
list file, and review each new version before you update it (see [limitations](/reference/limitations#installing)).

To see what your server offers, run:

```sh
foliwake source plugins
```

It lists the installed connectors, the ones that are disabled by configuration, any that failed to load (with the
reason), and providers that are planned but not available yet, such as Notion or WordPress.

## Choose a connector

- **Authors write Markdown in a folder next to the site.** Use local Markdown. The [quickstart](/guide/quickstart)
  sets it up.
- **Content lives in a Git repository and changes through commits or pull requests.** Use the Git connector:
  [connect a Git repository](/guide/connect-git).
- **Authors keep Markdown files in a shared Drive folder**, for example with Google Drive for desktop. Use the Drive
  connector: [connect a Google Drive folder](/guide/connect-google-drive).
- **Authors write in Google Docs.** Use the Google Docs connector. It has no step-by-step guide yet.
- **Content lives in Drupal.** Use the Drupal connector: [publish from Drupal](/guide/drupal-publishing) and
  [connect the Drupal editor](/guide/drupal-integration).

One site can combine several sources, for example Git for `/docs` and Drupal for `/news`.

### Data files {#data-files}

On a site with data files (`"files": {}` in the site entry, see [writing content](/guide/writing-content#data-files)),
a page can link a GeoJSON file, an MP3, or a text or indexed file (`.fwix`) the site allows, with its companion files.
Two connectors read them:

| Connector | Data files |
| --- | --- |
| `local-markdown` (also a created site's project pages) | Yes |
| `git-markdown` | Yes, from the same commit as the page ([details](/guide/connect-git#what-it-reads)) |
| `google-drive-markdown`, `google-docs`, `drupal` | Not yet: linking a data file fails the sync (`SOURCE_MEDIA_INCOMPLETE`) |

Both apply the same rules: which files a page brings (the data file, its companion record
`<file>.companions.json`, the companion files the record names, an MP3's narration sidecar), their types and their
size limits.

## The folder of a local source

The folder of a `local-markdown` source must exist before a command reads the site, also when it has no pages yet.
A missing one stops `foliwake dev`, `page check`, `preview` and `publish` with `SOURCE_FOLDER_MISSING`, which names
the source ([what to do](/reference/troubleshooting)).

## Add a source

There are three ways to add a source to a site:

- **CLI, checked first:** `foliwake source add` checks the source before it saves anything. It checks the entry,
  the credentials, the connection, and the files with their page addresses. Then it asks, and saves:

  ```sh
  foliwake source add --site my-site --id docs --owns /docs --folder "<Drive folder link>" \
    --key GOOGLE_SA_KEY                                                    # Google Drive
  foliwake source add --site my-site --plugin git-markdown --id docs --owns /docs \
    --repository https://github.com/acme/docs [--branch main] [--token DOCS_TOKEN]
  foliwake source add --site my-site --plugin drupal --id news --owns /articles \
    --base-url https://cms.example.org --language en --language es
  ```

  `--mappings rules.json` adds path mapping rules; `--check-only` saves nothing; `--yes` saves without asking. A
  Google Drive source gets `identity: file-id` unless you pass `--identity`. Without `--key` the key name is `GOOGLE_SA_KEY`;
  pass `--key` to use another name of your own. The same command run again changes nothing. Another entry under a used id is refused.
- **Dashboard:** open the site, then **Sources** › **Add a source**. The form shows the settings and credential
  fields of the chosen connector.
- **By hand:** `foliwake site edit --site <site>` opens the site's settings in your editor. Add an entry to `sources`
  and save.

Both check the entry before saving. Saving changes the configuration only. It does not sync, preview or publish.

## Check a source

`foliwake source check` checks sources without changing anything: the entry, its credentials (set or not), the
connection and, with `--listing`, the files the source would read and the page address each one would get.

```sh
foliwake source check --site my-site                              # every source that syncs
foliwake source check --site my-site --source docs --listing      # one source, with its files and addresses
```

A file whose address comes from its own `path:` line shows "(decided by the file)". A file that no rule fits is
listed with the reason: the first sync refuses until it is mapped or ignored. For a Google Drive source, a folder the
service account cannot open names the account's e-mail address to share the folder with.

To check an entry before it is saved, give it as `--input`:

```sh
foliwake source check --input '{"site": "my-site", "candidate": {"id": "docs", "plugin": "git-markdown", …}, "listing": {}}'
```

An organisation admin's candidate follows the same rules as saving it
([what an organisation admin may change](/guide/accounts#what-an-organisation-admin-may-change)): its credentials must
be variables of the site (`<SITE>__…`, such as `MY_SITE__DRIVE_KEY`) and it may not name a path on the server (a local
folder). Otherwise
the check is refused with `FIELD_SERVER_OWNED` before anything is contacted, without saying whether the variable is
set. The installation's owner checks any candidate.

Nothing is saved, synced or published. A listing reads the whole source once (for Google Drive, every Markdown file);
the files are kept in the source's download cache, so the first sync after the source is saved does not read them
again.

Path mapping rules (`mappings`) are not part of the dashboard form. Add them with `foliwake site edit`, or with
`foliwake site set --site <site> sources.<n>.mappings '<rules as JSON>'`. The dashboard keeps them when you save
the other settings. The [Google Drive guide](/guide/connect-google-drive#map-folders-to-page-paths) explains the
rules; they work the same for every connector.

## Sync, preview, publish

A sync reads a source into a private snapshot. Preview and live do not change until you preview and publish:

1. Sync the source: **Sources** › **Update this source** in the dashboard, or `foliwake source sync`.
2. Review the preview.
3. Publish the pages you reviewed from **Pages** in the dashboard, or with `foliwake publish`.

See [preview and publish](/guide/preview-publish) for the details.

## Pause a source

Pause a source (`"enabled": false`; the CLI and core call it disabling) when its pages should stay as they are while
nothing is read from it, for example an old source whose pages moved to a new one at another path, or a new source
that keeps failing (a Git host's rate limit) and blocks every preview. A paused source:

- is not synced: **Update preview** and `foliwake source sync` skip it, and a sync or push that names it is refused;
  its errors no longer block a preview or a publication of the site;
- keeps its pages in the preview from its last accepted snapshot (no new read), and keeps its pages on live until
  someone unpublishes them; publishing one of them publishes that kept version;
- keeps its page paths: no other source can take them;
- shows as **Paused** on **Sources**; its old failures no longer count as something that needs attention.

In the dashboard, open the source on **Sources** and choose **Pause source…** (site admins). A source that has never
been fetched successfully blocks every preview of its site; its card then offers **Pause this source**. **Resume
source…** switches it back; its next sync continues from its kept snapshot. On a server, both are recorded with who
changed it (the site's history and audit). Clients of the server's API call core `sources.disable` and
`sources.enable`. On a server that keeps its sites in the site database, the CLI can set the flag directly:

```sh
foliwake site set --site my-site sources.<n>.enabled false   # what sources.disable writes (n: the source's index)
foliwake site set --site my-site sources.<n>.enabled --unset # enabled again
```

In a project file, write `"enabled": false` on the source's entry. A local Markdown folder cannot be paused: it has no kept
snapshot, preview reads the folder itself.

## Remove a source for good

A paused source keeps its entry, its page paths, its pages in the preview and its files on the server. When a site has
moved to another source and the old one is never needed again, take it out:

1. Take its pages off live (on **Pages**, or `foliwake page unpublish <page-id>…`) and pause it.
2. On **Sources**, choose **Remove source…** under ⋯ of the paused source (site admins). The plan changes nothing and
   says how many pages leave the preview, how much disk space the source holds, and what stands in the way, with the way
   out of each.
3. Type the source's ID to confirm. The source leaves the settings, and nothing reads it any more. Foliwake then makes a
   preview of every page and checks that it holds exactly the pages of live and of the other sources. It never
   publishes.
4. Its files go about a week later. **Removed sources**, under the list, says when.

Your yes covers the steps the question names, and no others: a yes to comparing the preview never makes a new one.
Right before each step that changes something, the plan is read again. When it is not the one you agreed to, or an
answer of the server was lost, that step is not started, and you are asked about the plan of now. The server itself
checks once more that the preview is the same one, and, when it takes the source out or compares, that the settings
are. It does not check the settings when it makes the preview: one that starts in the moment they are saved may be
made with the new ones. You are asked again after it then.

You can close the dialog, or the whole page, at any moment. A removal that is not finished stays under **Removed
sources** with **Go on…**, which starts with what the plan says now; steps that are done are not repeated. A preview that
failed or was cancelled is not made again by itself.

When the server stopped while it made the preview, or the storage did not say whether it arrived, the dialog and the
row say that it stopped halfway, also when the preview is there already, and offer
[**Finish it**](/guide/preview-publish#finish-what-stopped-halfway). Nothing else is started before that. Then the plan is read
again, and you confirm what it says now.

From the command line, `foliwake source remove <source-id>` does steps 2 to 4: it shows the plan (`--dry-run`: only
that), asks for the source's ID, makes the preview and lets the server compare it. It never publishes. When something
else changed the plan meanwhile, it asks again. A removal that was interrupted is run again and goes on. Clients of the
server's API call core `sources.removePlan` and `sources.remove`, with `channels.preview` in between.

**It cannot be undone.** The page IDs of the source are never used again, and neither is its own ID; a new source gets
an ID of its own. Its page paths are free at once. Foliwake deletes nothing at Google, GitHub or wherever the source
read from. Live, its history and rollback stay as they are: a rollback may bring pages of the source back, which can
then be read and taken off live, but not edited.

The source's files on the server go about a week later, with the cleanup that follows a sync, or with
`foliwake source gc --apply`. Its credentials stay; the plan names those that no other source uses.

The removal is refused, and nothing is changed, while a page of the source is live, an operation of the site has not
finished, new code waits in the preview, the live code reads tables of the source, or the editor integration has a
command that has not ended; and when it is the only source or only a local folder would be left.

**With an editor integration:** let it end its commands and stop it (`foliwake integration serve`, or the server)
before a removal. Take a connection that names the source out of its file, and start it again after the removal.

**Update every engine of the site first**, and do not go back to an older version after a removal: an older engine knows
nothing of it. To go back, restore the settings and the state folder from before the removal together.

**After restoring a backup.** An older copy of the settings does not bring the source back; the removal, run again,
takes its entry out. When the state folder is the older one, previews and publications are refused with
`SOURCE_RETIREMENT_LOST` or `SOURCE_BOUND_ID_REMOVED` until you run the removal again. It first asks only about writing
back every removal the state folder lost, and says which; this removes nothing else. Then go on with the removal of
each.

## Credentials

A source's `credentials` maps each field the connector needs to a name, such as
`{ "serviceAccountKey": "GOOGLE_SA_KEY" }`. The server finds the value of a name at each sync or check:

1. in the server environment, when a variable of that name is set (it always wins);
2. among the values stored on the server with `foliwake credential set`.

```sh
foliwake credential set GOOGLE_SA_KEY --from-file key.json            # the installation's owner only
printf %s "$TOKEN" | foliwake credential set DOCS_GIT_TOKEN --from-stdin
foliwake credential list                                              # set or not, where from, which sources use it
foliwake credential rm OLD_KEY                                        # refused while a source uses the name
```

A value is read from a file or standard input, never from the command line, and is never shown again: not by `list`,
not in errors or logs. A stored value is used by the next sync without a restart. Stored values live in
`<data>/credentials/` (one private file per name; `FOLIWAKE_CREDENTIALS_DIR` names another folder). Add `--server` to
run the commands against a remote server.

Some names are **reserved for the server itself**, and a source that names one is refused when the settings load and
again before a sync or check (the connector is never given the value): every name that starts with `FOLIWAKE_` (the
server's settings, sign-in and preview secrets, store keys, mail and integration tokens), a site's preview token
`<SITE>__PREVIEW_TOKEN`, and the trace exporter's `OTEL_…` settings. Give a source a name of its own, such as
`GOOGLE_SA_KEY` or one in the site's namespace (`MYSITE__DOCS_TOKEN`). A source that still names a reserved name, such
as an older `FOLIWAKE_GOOGLE_SA_KEY`: store the value under a new name, change the source to it, then remove the old
one (`foliwake credential rm`).

