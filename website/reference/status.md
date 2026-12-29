# Feature status

Foliwake is an **early beta**. We run our own sites on it, and everything below may still change between versions.

"Available" means the feature is on `main` and covered by its tests. It does not mean that a particular server runs it.
What each feature cannot do yet is in the [current limitations](/reference/limitations).

## Available on main

### Where content comes from

| Feature | What it does today |
| --- | --- |
| Project folder | An admin or developer sends the Markdown pages and pictures of `content/` to the server with `foliwake preview`. See [writing content](/guide/writing-content). |
| Git | Reads Markdown, pictures and data files from a GitHub or GitLab branch; GitLab deploy tokens do not work. See [connect a Git repository](/guide/connect-git). |
| Google Drive folder | Reads Markdown files and pictures and, when you turn it on, Google Docs documents of a folder. On by default. See [connect a Google Drive folder](/guide/connect-google-drive). |
| Google Docs | Reads the documents you name, each as one page; not every Docs element is supported. See [content sources](/guide/sources). |
| Drupal | Reads published articles in the languages you name, with pictures; no other content types. See [content sources](/guide/sources). |
| Several sources in one site | Each source owns its page paths, and each page has one source. See [content sources](/guide/sources). |
| Removal of a source | `foliwake source remove` takes a paused source out of a site for good; the dashboard can only pause one. See [remove a source](/guide/sources#remove-a-source-for-good). |

### Pages, tables and data

| Feature | What it does today |
| --- | --- |
| Blocks | Your site's code defines blocks, and authors write them as `:::name`; content that does not fit is reported. See [write a block](/guide/write-a-block). |
| Block catalog | Developers and authors see the site's blocks, with the examples their developer wrote. See [block examples](/guide/block-examples). |
| Header, footer and page templates | One header and footer for all pages, and a style and allowed blocks for a group of pages. See [header and footer](/guide/header-and-footer) and [page templates](/guide/templates). |
| Collections | Pages show entries of a table (CSV, JSON, JSONL) by reference. Off until the site has the setting `collections`. See [structured content](/guide/structured-content). |
| Google Sheets | A tab of a Sheet in a connected Drive folder can be the table of a collection. See [Google Sheets](/guide/structured-content#google-sheets). |
| Data files | Pages link GeoJSON and MP3 files and, if you allow them, CSV, JSON and text. Off until the site has the setting `files`. See [data files](/guide/writing-content#data-files). |
| Indexed files | A page looks up single records in a large `.fwix` file without loading all of it. See [data files](/guide/writing-content#data-files). |
| Videos | Pages link `.mp4` files once the site allows them; Foliwake does not convert them. See [videos](/guide/configuration-storage#videos). |
| Redirects | A table of old and new addresses is previewed, published and rolled back with the site. It goes live through the server's API, or with a release of new code; the dashboard and the command line have no control of their own for it. See [redirects](/guide/redirects). |

### Media catalog

| Feature | What it does today |
| --- | --- |
| Files by name | Pictures, recordings, videos, tables, map data and other files have a name, folders and tags, and pages use them as `asset:<name>`. Originals of pictures are private; any other published file can be downloaded by anyone who has its address. See [pictures from the media catalog](/guide/writing-content#media-catalog). |
| Upload | The **Media** screen takes pictures; `foliwake asset add <file> --as <name>` takes every kind. See [files from the media catalog](/guide/writing-content#media-files). |
| Versions | A new file under the same name (`--update` on the command line) is a new version; earlier ones stay, and you can restore them. See [the dashboard](/guide/preview-publish#use-the-dashboard). |
| Viewers | The **Media** screen shows pictures, 3D models (`.glb`), drawings, texts and PDFs, and plays recordings and videos. See [files from the media catalog](/guide/writing-content#media-files). |
| Where a file is used | You see which pages use a file, and which files no page uses. See [the dashboard](/guide/preview-publish#media-on-no-page). |
| Drafts | You try a picture on your computer, compare it with the current version and send the ones you choose. See [try a picture before you upload it](/guide/writing-content#draft-pictures). |
| Trash | A file that no page shows can go to the trash and come back; nothing is deleted. See [the trash](/guide/writing-content#media-trash). |

### Preview and publish

| Feature | What it does today |
| --- | --- |
| Preview, then publish | You publish the pages you choose as the preview showed them. While new code waits in the preview, they go live on the current code instead. See [preview and publish](/guide/preview-publish). |
| Release diff | `foliwake release diff` shows how the preview differs from live before you publish. See [the command](/reference/cli#foliwake-release-diff). |
| Undo and rollback | You take a page off live, or make an earlier version of the whole site live again; one page cannot be rolled back alone. See [undo a publication](/guide/preview-publish#undo-a-publication-take-a-page-off-live). |
| Website history | Accounts with authority over the installation open every published version at its own address. See [website history](/guide/docker-installation#website-history). |
| New site code | Once you turn the workflow on, a push to `main` rebuilds every live page. By default code and pages then go live by themselves when the checks pass; with `codeRelease: manual` they wait for you. See [roll out frontend code](/guide/code-rollout). |
| Branch previews | The code of a Git branch, with the shared preview content, has its own address. See [branch previews](/guide/branch-previews). |
| Publish from Drupal | Editors update the preview and publish an article inside Drupal; it needs a Drupal module and the integration service. See [publish from Drupal](/guide/drupal-publishing). |
| Author extension | The server lets a browser extension preview and publish the page of a Google Docs document. See [author extension](/guide/author-extension). |

### Run a server

| Feature | What it does today |
| --- | --- |
| Docker package | `foliwake docker install` starts a server with dashboard, API, preview and live on one address. See [install with Docker](/guide/docker-installation). |
| Dashboard | Pages, media, sources, code, history and settings of every site, for accounts with authority over the installation. An organisation's admin manages members there and sites with the command line; authors manage only their own computers there. See [who sees what](/guide/accounts#the-dashboard). |
| Accounts and roles | Organisations with the roles `admin`, `developer` and `author`, invitations, and sign-in by e-mail link. See [accounts](/guide/accounts). |
| Mail | The server sends sign-in links through Resend; without mail, an operator prints them for accounts that exist; an invited person without an account cannot sign in. See [accounts](/guide/accounts). |
| Several sites | One server runs many sites, each with its own storage, state and addresses. See [run Foliwake for a team](/guide/run-for-a-team). |
| Sites on the server | The server keeps the settings of its sites, with their history; `foliwake site` creates, links, changes and deletes them. See [create a site](/guide/docker-installation#create-a-site-on-it). |
| Backup of the data | `foliwake docker backup` and `restore` save and bring back the data volume; an S3 or R2 bucket is not in it. See [back up and restore](/guide/docker-installation#back-up-and-restore). |
| One archive for a lost server | The engine puts the data and the server's settings into one archive. Today you run it with `docker run`, not with `foliwake docker`. See [bring a lost server back](/guide/docker-installation#bring-a-lost-server-back-from-one-archive). |
| Storage move | The owner moves a site to another disk or bucket under **Settings › Storage**. It is refused once the site has a media catalog, and for files over 256 MiB. See [limitations](/reference/limitations#storage-move-large-files). |
| Storage graph | An admin sees which stored files a page uses and whether one is missing: on **Pages** in the dashboard, or with `foliwake inspect page`. See [the storage graph](/guide/configuration-storage#storage-graph). |

### Deliver the live site

| Feature | What it does today |
| --- | --- |
| Delivery service | It serves live pages from your storage alone: a folder on the server or an S3-compatible bucket. See [how Foliwake works](/guide/how-foliwake-works). |
| Varnish | The Docker package can run a Varnish cache, cleared for the changed pages after each publication. See [a Varnish of the instance](/guide/docker-installation#a-varnish-of-the-instance). |
| Cloudflare Worker | Live pages from Cloudflare Workers and an R2 bucket, cleared by tag; you build and deploy the Workers yourself. No production site uses it yet. See [the Worker guide](/guide/deploy-cloudflare-worker). |
| Picture sizes | Foliwake stores smaller copies of large pictures (not of GIFs), or Cloudflare Images resizes them. See [configuration and storage](/guide/configuration-storage). |

### Tools for developers

| Feature | What it does today |
| --- | --- |
| `foliwake` on npm | The command line for servers and projects; it needs no checkout of the engine. See the [CLI reference](/reference/cli). |
| `foliwake create` | A new site project with sample pages, tests and GitHub workflows; `npm create foliwake` makes the same site code without a server. See [create a site](/guide/create-a-site). |
| `foliwake dev` | Shows your pages and code while you edit, with local, preview or live content. See [develop a frontend](/guide/frontend-development). |
| Code releases from CI | With a CI key, a pipeline releases and rolls back code and updates branch previews. A deploy that goes live also puts the current text of the live pages live. The key cannot publish chosen pages alone or roll back the whole site. See [release code from CI](/guide/docker-installation#release-code-from-ci). |
| npm packages | Packages to write and check blocks and to show pages in React, Next.js or another app. See the [SDK docs](https://sdk.foliwake.org/reference/). |

## In draft

Work in progress, not on `main`:

- Removing a source in the dashboard.
- Finishing interrupted work from the dashboard.
- One archive for a lost server, made and restored by `foliwake docker` itself.
- Moving a site's storage from the command line.

## Planned

- Work on pages in the dashboard for accounts without authority over the installation.
- Branch previews with their pages rebuilt against the branch's code.
- More content sources, such as Notion, WordPress and Microsoft Word.
- More caches: Fastly and Akamai.
