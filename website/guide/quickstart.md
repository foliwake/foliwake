# Quickstart

In about 20 minutes you run Foliwake on your own computer, create a site, change a page and publish it, then roll
the change back. Everything stays on your computer: the server runs in Docker and keeps the sites in its own volume.
You need no cloud account, no S3 bucket and no sign-up with us.

::: warning Early beta
Foliwake is an early beta. Commands, settings and storage formats may change between versions, sometimes without a
migration. Do not run a production site on it yet. See [feature status](/reference/status) and
[current limitations](/reference/limitations).
:::

## What you will have

- A Foliwake server in one Docker container, with its dashboard at `http://localhost:8080`.
- A site `mytest`: its code (blocks, styles) in a Git repository and its pages in Markdown.
- The site live at `http://mytest.live.localhost:8080/` and its preview at `http://mytest.preview.localhost:8080/`.
- One change published and rolled back, and one mistake in a block caught before it could go live.

## Before you start

- **Docker 23 or newer, installed and running**, with **Compose 2.24 or newer**. Foliwake runs in Docker; without it nothing
  below works. Install [Docker Desktop](https://docs.docker.com/get-started/get-docker/) (macOS, Windows, Linux),
  or on Linux the [Docker engine](https://docs.docker.com/engine/install/) with the
  [Compose plugin](https://docs.docker.com/compose/install/linux/) (not the old `docker-compose`); OrbStack and
  colima work too. Check it:

  ```sh
  docker run --rm hello-world     # Docker runs
  docker version                  # Client 23 or newer (older ones are not supported yet)
  docker compose version          # 2.24 or newer
  ```

- **Node.js 22.22 or newer** with npm (`node --version`), and **Git** with your name and e-mail set
  (`git config --global user.name`).
- A browser on the same computer, for the first sign-in.

## 1. Install the command line {#install-the-cli}

```sh
npm install -g foliwake
foliwake --version            # 0.14.0 or newer
```

No global install? Use `npx foliwake` instead of `foliwake` in every command below.

If `npm install -g` fails with `EACCES`, point npm's global folder at your home once
(`npm config set prefix "$HOME/.local"`, with `~/.local/bin` on your `PATH`) and install again; do not use `sudo`.
To update later: `npm install -g foliwake@latest`.

## 2. Start the server

```sh
foliwake docker install       # Enter accepts the defaults; type the owner's e-mail address
```

The image `ghcr.io/foliwake/foliwake` is public: no `docker login` is needed. `install` asks a few questions, starts
the container and prints a one-time sign-in link for the owner (valid 15 minutes). Open it: you are in the dashboard
at `http://localhost:8080`. A new link at any time: `foliwake docker link`.

This quickstart uses commands. You own this server, so you can also work in the **dashboard**: once the site exists
(step 3), it shows the site's pages, its preview and live versions, publishes the pages you pick, lists every
published version and connects content sources. The steps below say where to find it there.

People you invite as `admin`, `developer` or `author` do not see these screens. Their dashboard has **Signed-in
computers** and, except for authors, the list of **Members**. Admins work with the `foliwake` command as here. Developers
link a site that exists and preview it; to publish they need [live access](/guide/accounts#roles). Authors cannot run `foliwake preview` and use the author extension or Drupal
([what authors can use](/guide/accounts#what-authors-can-use)). A person without an account can accept an invitation
only when the server [sends mail](/guide/accounts#sign-in-links-and-mail).

Where things are kept: everything the server stores (sites, releases, pictures, accounts) is in the Docker volume
`foliwake_data`. "Where to keep the sites · The data volume" is the default; an S3 or R2 bucket of your own is an
option for production, not needed here. Details: [install with Docker](/guide/docker-installation).

## 3. Create a site

```sh
cd ~
foliwake create mytest        # "mytest" is your site's name: pick any (up to 12: a-z, 0-9, -)
cd mytest
```

When it asks "Connect to a Foliwake server?", choose **Another server…** and press Enter to take the address it
offers, `http://localhost:8080`. This quickstart calls the site
`mytest`; if you chose another name, use it wherever `mytest` appears below (also in the addresses, such as
`http://<your name>.live.localhost:8080/`).

`create` makes a folder with a small sample site, signs the command line in when needed, creates the site `mytest`
on the server and links the folder to it. On a computer without a system keychain (a Linux server or a container)
the sign-in keeps its token in `~/.config/foliwake/credentials.json`, readable only by you, and says so (CLI 0.12 or
newer; with an older one, run `foliwake login http://localhost:8080 --insecure-storage`, then `foliwake site create
mytest` in the folder).

The two parts you will touch:

| Folder | What it is |
| --- | --- |
| `content/` | The pages, one Markdown file each. This is what authors write. |
| `components/` | The site's **blocks** (see below): how special parts of a page look and behave. This is what developers write. |

The rest (`styles/`, `scripts/`, `site.yaml`, `tests/`) is the site's look and settings; more on `styles/` below.

**Pages and blocks, in one minute.** A page is ordinary Markdown: headings, paragraphs, lists, pictures. Sometimes
a page needs something more than plain text, such as a highlighted note, a quiz or a list of steps. Such a piece
is a *block*. The author marks it in the page with `:::` and its name:

```md
:::note

Don't forget to commit your changes.

:::
```

The blank lines are needed: without them the page shows `:::note` as text.

The site's code decides how a `note` looks. The author only writes the text.

**How it looks.** Authors never style anything: the Markdown becomes plain HTML, and the site's CSS styles it.
`styles/styles.css` is linked by every page and styles the ordinary parts (fonts, colours, headings, paragraphs,
lists, pictures). Each block brings its own CSS next to it, for example `components/note/note.css`. Change the CSS
and every page follows; change a page and its look stays the same. The sample site comes with one block, `note`
(the default template `minimal`); `foliwake create mytest --template examples` makes a site with two pages and
three blocks (`note`, `quiz`, `steps`) instead. You do not need to write a block for this quickstart. On a real
site, pages can also come from Git, Google Drive or Drupal instead of `content/` ([content sources](/guide/sources)).

## 4. See it while you work

```sh
foliwake dev --watch          # http://127.0.0.1:3000/, block catalog at /_dev/blocks
```

The development server renders your pages as you save them. It runs in a short-lived Docker container from the
same image as the server, with this folder mounted, so the first start takes a few seconds. If a save does not
show up, restart it with `--watch-polling`. Try both kinds of change:

- **Text:** open `content/index.md`, change the first heading, save. The page in the browser follows.
- **Look:** open `styles/styles.css`, change `--color-accent` (for example to `#c2410c`; in dark mode the value
  under `prefers-color-scheme: dark` a few lines below), save. Links change colour on every page.

Stop it with Ctrl+C when you are done, and commit the style change: the server takes the site's code (styles,
scripts, blocks) from your last commit, and the pages from `content/` as they are.

```sh
git commit -am "Orange accent"
```

## 5. Preview and publish

```sh
foliwake preview              # http://mytest.preview.localhost:8080/
foliwake publish              # http://mytest.live.localhost:8080/
```

`preview` sends the pages of `content/` and the code of your last commit to the server and builds a preview. The
preview is for signed-in accounts of the site; open it in the browser you signed in with.
It shows your new text, still with the styles that are live; the orange accent comes with `publish`
([see new code before it goes live](/guide/operate#review-new-code)).

`publish` lists the pages it will put live and asks first. When the preview has new site code (your style change),
it says so and asks to release the code together with the pages, because new code changes every page of the site. In scripts, `--yes` alone never releases code: use `foliwake publish --yes --with-code`. The live site is open
to everyone who can reach the port.

::: tip In the dashboard
**Pages** shows each page as the server last received it, in the preview and live. The dashboard does not see the
files on your computer: the pages of `content/` reach it when you run `foliwake preview` in the folder. Pages from Git
or Google Drive arrive when the source syncs (**Sources** › **Update this source**). **Update preview** builds
the preview from what the server has, every page that differs from live is ticked, and **Publish N pages…** asks
once and puts the ticked ones live. The three columns link to the preview and the live site.
:::

Browsers and `curl` resolve `*.localhost` to your computer, so no DNS is needed. Other programs may not: Node.js uses
the system resolver, which on Linux without systemd-resolved (Debian 12, most containers) answers nothing for these
names. Then add `127.0.0.1 mytest.live.localhost mytest.preview.localhost` to `/etc/hosts`
([when `*.localhost` does not resolve](/guide/docker-installation#localhost-names)).

## 6. Change a page and roll it back

Edit `content/index.md` again, then:

```sh
foliwake preview
foliwake publish              # only the changed page goes live; code and pictures stay the same
foliwake release rollback     # one step back: shows what changes, then asks
```

`release rollback` without a release undoes the latest change to live, like **Undo** in the dashboard: the release
that was live before it becomes live again, as a new release. It lists each page that changes and whether the code
does, and asks before it acts (in scripts: `--yes`; `--json` alone only prints the plan). Run it again to undo the
rollback. If live changes while it asks, nothing is changed. This needs `@foliwake/cli` 0.14.0 or newer
(`foliwake --version`).

The rollback changes live, not your files: `content/index.md` still has your edit, so the next `foliwake publish`
puts it live again unless you change the file back. More in [preview and publish](/guide/preview-publish).

::: tip In the dashboard
**History** lists every published version; **Browse version N** shows the whole site as it was then, and **Make live
again…** makes it live again (pages and code) after a confirmation. On **Pages**, **Undo** under **Live** takes back the
last publication when it changed no redirects and there were pages before it, and a page's details offer **Take off
live…**.
:::

## 7. Optional: see what the server refuses

The server checks the site's code before it uses it, so a broken block never reaches a page. You can run the
same checks on your computer:

```sh
npx @foliwake/site-check
node --test "tests/*.test.mjs"
```

Now break the `note` block on purpose: in `components/note/note.json`, change the type of the `text` field from
`"text"` to `"paragraph"` (a type that does not exist) and check again:

```text
components/note/note.json:6:23 error BLOCKS_PACK_INVALID note /fields/1/type: Unknown field type "paragraph".
    fix: Use one of: text, heading, list, choices, quote, image.
```

A commit with this error never reaches the preview, let alone the live site. Put `"text"` back
(`git checkout components/note/note.json`) and the check is clean again.

## Without a server

Only want to write blocks? `npm create foliwake@latest my-site -- --template examples` makes the same site code
from npm alone (note the `--` before `--template`), and `npx @foliwake/site-check` checks it; no Docker, no
`foliwake` command. Rendering pages needs the server.

## Next steps

- **Your own blocks:** [the block tutorial](https://sdk.foliwake.org/blocks/tutorial),
  [write a block](https://sdk.foliwake.org/blocks/write-a-block),
  [the checks](https://sdk.foliwake.org/blocks/site-check).
- **Content from elsewhere:** add the pages of a public Git repository to `mytest` under `/demo`
  ([try it with the demo content](/guide/connect-git#try-it-on-the-quickstart-site)), or connect
  [Git](/guide/connect-git), [Google Drive](/guide/connect-google-drive) or [Drupal](/guide/drupal-integration).
- **Production:** run the server on a machine of your own and keep the sites in your own S3-compatible bucket
  (AWS S3, Cloudflare R2, MinIO; [storage settings](/guide/docker-installation#settings)), behind a CDN or a
  [Cloudflare Worker](/guide/deploy-cloudflare-worker). The bucket and its costs are yours.
- **Pages inside a React or Next.js app:** [embed pages](https://sdk.foliwake.org/embed/next).
- **How it works:** [architecture and concepts](/guide/concepts).
