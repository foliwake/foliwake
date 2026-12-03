# Quickstart

In about 20 minutes you run Foliwake on your own computer, create a site, change a page and publish it, then roll
the change back. Everything stays on your computer: the server runs in Docker and keeps the sites in its own volume.
You need no cloud account, no S3 bucket and no sign-up with us.

::: warning Early beta
Foliwake is an early beta: commands, settings and storage formats still change between versions. Good for trying
it out; not ready for production. See [feature status](/reference/status) and
[current limitations](/reference/limitations).
:::

## What you will have

- A Foliwake server in one Docker container, with its dashboard at `http://localhost:8080`.
- A site `mytest`: its code (blocks, styles) in a Git repository and its pages in Markdown.
- The site live at `http://mytest.live.localhost:8080/` and its preview at `http://mytest.preview.localhost:8080/`.
- One change published and rolled back, and one mistake in a block caught before it could go live.

## Before you start

- **Docker, installed and running**, with **Compose 2.24 or newer**. Foliwake runs in Docker; without it nothing
  below works. Install [Docker Desktop](https://docs.docker.com/get-started/get-docker/) (macOS, Windows, Linux),
  or on Linux the [Docker engine](https://docs.docker.com/engine/install/) with the
  [Compose plugin](https://docs.docker.com/compose/install/linux/) (not the old `docker-compose`); OrbStack and
  colima work too. Check it:

  ```sh
  docker run --rm hello-world     # Docker runs
  docker compose version          # 2.24 or newer
  ```

- **Node.js 22.22 or newer** (`node --version`), **pnpm** (`corepack enable`) and **Git**, with your name and e-mail
  set (`git config --global user.name`).
- A browser on the same computer, for the first sign-in.

## 1. Install the command line {#install-the-cli}

The full `foliwake` command runs from a checkout of the open repository:

```bash
git clone https://github.com/foliwake/foliwake.git ~/foliwake
cd ~/foliwake && pnpm install && pnpm build
npm link                      # makes `foliwake` a command in every terminal
foliwake --version
```

::: warning The `foliwake` package on npm is not enough yet
`npm install -g foliwake` (or `@foliwake/cli`) gives a smaller command: it signs in and works with sites on a
running server, but it cannot install the server (`docker install`) or run the local development server (`dev`).
Use the checkout above for this quickstart. If you installed the npm package earlier, remove it
(`npm uninstall -g foliwake @foliwake/cli`) so it does not shadow the linked command.
:::

To update: `git pull && pnpm install && pnpm build` in the checkout. With nvm, `npm link` belongs to the current
Node version: run it again after switching versions. If `npm link` fails with `EACCES`, point npm's global folder at
your home once (`npm config set prefix "$HOME/.local"`, with `~/.local/bin` on your `PATH`) and link again;
do not use `sudo`. Use `npm link`, not a shell alias: tools started by npm scripts cannot see aliases.

## 2. Start the server

```sh
foliwake docker install       # Enter accepts the defaults
```

The image `ghcr.io/foliwake/foliwake` is public: no `docker login` is needed. `install` asks a few questions, starts
the container and prints a one-time sign-in link for the owner (valid 15 minutes). Open it: you are in the dashboard
at `http://localhost:8080`. A new link at any time: `foliwake docker link`.

Where things are kept: everything the server stores (sites, releases, pictures, accounts) is in the Docker volume
`foliwake_data`. "Where to keep the sites · The data volume" is the default; an S3 or R2 bucket of your own is an
option for production, not needed here. Details: [install with Docker](/guide/docker-installation).

## 3. Create a site

```sh
cd ~
foliwake create mytest        # Connect to a Foliwake server? → http://localhost:8080
cd mytest
```

`create` makes a folder with a small sample site, signs the command line in when needed, creates the site `mytest`
on the server and links the folder to it.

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

The site's code decides how a `note` looks. The author only writes the text.

**How it looks.** Authors never style anything: the Markdown becomes plain HTML, and the site's CSS styles it.
`styles/styles.css` is linked by every page and styles the ordinary parts (fonts, colours, headings, paragraphs,
lists, pictures). Each block brings its own CSS next to it, for example `components/note/note.css`. Change the CSS
and every page follows; change a page and its look stays the same. The sample site comes with three blocks
(`note`, `quiz`, `steps`); you do not need to write one for this quickstart. On a real site, pages can also come from
Git, Google Drive or Drupal instead of `content/` ([content sources](/guide/sources)).

## 4. See it while you work

```sh
foliwake dev --watch          # http://127.0.0.1:3000/, block catalog at /_dev/blocks
```

The development server renders your pages as you save them. Try both kinds of change:

- **Text:** open `content/index.md`, change the first heading, save. The page in the browser follows.
- **Look:** open `styles/styles.css`, change `--color-accent` (for example to `#c2410c`; in dark mode the value
  under `prefers-color-scheme: dark` a few lines below), save. Links change colour on every page.

Stop it with Ctrl+C when you are done. Keep the text change, and **undo the style change** before you go on
(`git checkout styles/styles.css`): in this beta, new site code goes live through a separate step
([roll out frontend code](/guide/code-rollout)), and a preview built with code that is not live yet cannot be published
yet ([#10](https://github.com/foliwake/foliwake/issues/10)).

## 5. Preview and publish

```sh
foliwake preview              # http://mytest.preview.localhost:8080/
foliwake publish              # http://mytest.live.localhost:8080/
```

`preview` sends the pages of `content/` to the server and builds a preview of them. The preview is for signed-in accounts of the site; open it in the browser you signed in with. `publish`
lists the pages it will put live and asks first. The live site is open to everyone who can reach the port.

Browsers resolve `*.localhost` to your computer, so no DNS is needed. On some Linux set-ups Node.js and other
programs do not; then add `127.0.0.1 mytest.live.localhost mytest.preview.localhost` to `/etc/hosts`
([when `*.localhost` does not resolve](/guide/docker-installation#website-history)).

## 6. Change a page and roll it back

Edit `content/index.md` again, then:

```sh
foliwake preview
foliwake publish              # only the changed page goes live; code and pictures stay the same
foliwake site status --json   # live.site_release: live now; codeRollout.rollbackTo: the one before
foliwake release rollback <rollbackTo> --expect <site_release>
```

`--expect` names the live release you saw, so a rollback never drops a release nobody looked at. More in
[preview and publish](/guide/preview-publish).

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

- **Your own blocks:** [the block tutorial](https://sdk.foliwake.org/blocks/tutorial.html),
  [write a block](https://sdk.foliwake.org/blocks/write-a-block.html),
  [the checks](https://sdk.foliwake.org/blocks/site-check.html).
- **Content from elsewhere:** [Git](/guide/connect-git), [Google Drive](/guide/connect-google-drive),
  [Drupal](/guide/drupal-integration).
- **Production:** run the server on a machine of your own and keep the sites in your own S3-compatible bucket
  (AWS S3, Cloudflare R2, MinIO; [storage settings](/guide/docker-installation#settings)), behind a CDN or a
  [Cloudflare Worker](/guide/deploy-cloudflare-worker). The bucket and its costs are yours.
- **Pages inside a React or Next.js app:** [embed pages](https://sdk.foliwake.org/embed/next.html).
- **How it works:** [architecture and concepts](/guide/concepts).
