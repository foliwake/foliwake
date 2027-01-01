# Work with an AI agent

A coding or writing agent can work on a Foliwake site with the same files and commands as a person. This page is for
the person who lets it, and for the agent. It says what an agent can do, what stops it and what does not, and which
commands answer a program.

It describes version 0.33.0 of the `foliwake` command from npm. Where a command needs the engine itself, from a
[checkout of the repository](https://github.com/foliwake/foliwake), the page says so.

## Who does what

| The agent | The person |
| --- | --- |
| Writes and changes pages in `content/` and blocks in `components/` | Says what the page is for, and accepts the result |
| Checks its work and repairs the errors | Decides which warnings are fine |
| Saves drafts of pictures | Looks at the drafts and chooses which are sent |
| Makes a preview and tells how it differs from live | Looks at the preview, then publishes |
| Proposes what could go | Takes pages off live, puts files in the trash, removes sources, deletes sites |

The right column is a recommendation. The next section says how much of it Foliwake holds an agent to.

## What stops an agent {#what-stops-an-agent}

**The server checks these on every request.** An agent cannot talk its way past them:

- **The role of its account.** What each one may do is in [accounts and roles](/guide/accounts#roles).
- **What a change expects.** A publication names the preview that was reviewed (`--expect sr_…`) and is refused when the
  preview is another one now. Taking a page off live and a rollback name the live release in the same way.
- **The limits of a CI key.** It reads its sites, prepares, releases and rolls back their code and updates branch
  previews. It cannot publish chosen pages alone, upload files or roll back the whole site. It can still change live. A
  deploy that goes live also puts the current text of the live pages live; a release made with `migration prepare` can
  add and remove pages too; `code release` and `code rollback` change the code alone. ([More](/guide/accounts#ci-keys).)

**The command asks, but anybody who runs it can answer.** `publish`, `release rollback`, `code rollback`,
`page unpublish`, `account keys revoke`, `credential rm`, `asset send`, `source remove` and `site delete` ask in a
terminal. Without a terminal, or with `--json`, they stop with exit code 2 and change nothing, unless the answer is on the
command line: `--yes`, `--confirm <id>` or `--approved <SHA-256>`. (`release rollback --json` without a release only shows its plan.) This prevents accidents. It does not prove that a
person agreed, since an agent can write these flags too.

- `operation recover` asks only when a change that stopped on its way may go live now. It names each one, and the
  command that agrees: `--allow-live <op_…>` with `--yes`. When only the cache waits, it asks nothing.
- `publish --redirects` and `page unpublish --redirects` show which [redirects](/guide/redirects) change. When rows of
  the table would be left out, `--yes` is not enough: they want `--accept-omissions` too.

**Some commands do not ask at all**, because pipelines run them. `code release` and `migration commit` change
the live site at once, and so does `code deploy` when the site releases code automatically and its checks pass. `code release` and `migration commit` have to name the release they expect; `code release`
can fill it in with `--latest-live`. `asset trash`, `asset mv` and `asset tag` change Media at once,
although the server refuses to trash a file that a page of live or the preview shows.

**The rest is habit.** The [skill](#the-skill) tells an agent not to publish, delete or release code unless somebody asked
for that step. Nothing enforces it.

## Give it the smallest access {#smallest-access}

**No access to a server** is enough to write pages and blocks, look at them with `foliwake dev` and check them. Start
there.

**To make previews, give the agent an account of its own**, with the role `developer`, without live access and for one
site only. The owner of the server runs:

```bash
foliwake docker exec -- account invite --email agent@example.com --role developer --site mytest
```

The address must be a mailbox that you can read, and the server must [send mail](/guide/accounts#sign-in-links-and-mail):
without it, a new person or agent cannot accept an invitation. Then run `foliwake login <server>` where the agent works,
and approve it in a browser that is signed in as the agent, not as you.

Such an account may:

- send pages and code to the preview, sync sources and update branch previews;
- add files to Media, and also replace, rename and put them in the trash. Pages that are live keep the picture they were
  published with;
- cancel most operations that wait or run, remove branch previews, and finish an interrupted operation
  (`operation recover`), also a publication that somebody else had confirmed: the command names it and wants a
  `--yes` for it, which an agent can write;
- see the list of members of the organisation;
- make release 1 of a new site: its first code, without pages.

It may not publish pages, take them off live, release code after that, roll back, or change settings, sources and members.

**Its edits can still reach the live site through somebody else.** When anybody deploys code, every live page is built again
from its current source. With `codeRelease: auto`, the default, that goes live by itself, with the text the agent sent to
the preview and nobody published. Changed text does not stop it. Set
[`codeRelease: manual`](/guide/code-rollout#automatic-or-by-hand) before you let an agent change the pages of such a site,
and look at the preview before each release.

Two roles look smaller and are not:

- An `author` may publish. In a linked project folder it cannot run `foliwake preview` either, because that sends the
  code of the last commit too.
- A CI key can change the live site, its pages too.

**There is no key that may preview pages but not publish them.** Only the account above does that, with a sign-in that a
person approves.

**Keep the agent away from your own access.** The server sees an account, not who types:

- On a computer where you ran `foliwake login`, an agent under your user name has all your rights. Let it work under
  another user, in a container or on another computer.
- Whoever may use Docker on the computer that runs the server can do everything on it: `foliwake docker link` prints a
  sign-in link of the owner. The [quickstart](/guide/quickstart) is such an installation. Use it to try an agent, not to
  hold one back.

To end the access, remove the member under **Members** in the dashboard. Its commands stop at the next request. A browser
that had a preview open can go on reading that preview for up to 12 hours.

## The skill for pages and blocks {#the-skill}

The repository has a skill for agents,
[`skills/foliwake-authoring`](https://github.com/foliwake/foliwake/tree/main/skills/foliwake-authoring): the rules that
`foliwake page check` applies, in the words an agent needs.

| File | What is in it |
| --- | --- |
| `SKILL.md` | How to write a page and a block, the rules that are easy to break, the most common errors |
| `references/pages.md` | Front matter, sections, blocks, pictures and data files on a page, and every message with its fix |
| `references/blocks.md` | Definitions, styles, scripts and examples of blocks |
| `references/workflow.md` | Check, look, preview, publish, and what not to do without being asked |

`foliwake create` and `npm create foliwake` put a copy into a new project, in `.agents/skills/foliwake-authoring/`, and
write an `AGENTS.md` that tells an agent to read it first. Agents that load skills from `.agents/skills/` find it by
themselves. Others look in a folder of their own, for example `.claude/skills/`, and are led to it by `AGENTS.md`; if
yours does not read that file, name the skill in your request.

- For a project without the skill, copy the folder from the repository and add the pointer to its `AGENTS.md`.
- Do not edit the copy. Nothing updates it: replace it with the folder of the repository when you update Foliwake.
- Write the rules of your site into `AGENTS.md` or `README.md`: its words, which blocks to prefer, who publishes. The
  skill says that these win.

## Commands that answer a program {#commands}

Most commands take `--json` and print one JSON object on stdout. Which site and server a command acts on stands on stderr:
an agent should read that line before it goes on.

| Command | What it answers | Exit code |
| --- | --- | --- |
| `foliwake page check --json` | `pages`, `errors`, `warnings`, and `diagnostics` with file, line, code and fix | 1 with errors |
| `npx @foliwake/site-check --json` | The problems of the site's code: definitions, templates, settings. No Docker, no server | 1 with errors |
| `foliwake preview --json` | `siteRelease`, `previewUrl`, `notSent` (files left out), `problems`, and what the server reports in `redirects` and `leftOutLanguages` | 1 when refused |
| `foliwake release diff --json` | How the preview differs from live: pages, pictures and files, `warnings`, and in `publish` the command that publishes this preview | 1 when not all could be compared; with `--exit-code`, 2 when there are warnings |
| `foliwake asset check --json` | Every wrong `asset:` name on the pages here, with its places. Needs the engine | 1 when a name is wrong or something was not checked |
| `foliwake asset drafts --json` | Each draft of a picture: new, different, or the same as a version | 1 unless all are in Media |
| `foliwake publish --json` | `outcome`: `published`, `nothing`, `refused` or `unknown`; with `--redirects` also `partial`, and the review in `review` | 1 for `refused`, `unknown` and `partial`; 2 when nobody agreed |
| `foliwake redirects check --json` | The rows of the redirect table that are wrong or left out, with file, row and fix | 1 when the table is refused; with `--exit-code`, 2 when rows are left out |
| `foliwake redirects test <address> --json` | What the release answers at an old address, and the row that says so | With `--exit-code`, 2 for a 404 |
| `foliwake operation recover --json` | What it settled; when it needs a yes, `mayGoLive` and the `command` that agrees | 2 when nobody agreed; 3 while the cache waits |
| `foliwake site status --json` | The live release and the preview, `live.sitemap` and the `notes` of the server | |

In general 0 is done, 1 failed, 2 a wrong command line, and 3 says that live changed while a cache still has to be
cleared ([all codes](/reference/cli#how-every-command-works)).

**Look before you change.** These show a plan and change nothing: `asset send --list <file> --dry-run`,
`asset import <folder> --dry-run`, `source remove <id> --dry-run`, `source add --check-only`,
`publish --redirects --json` without `--yes`, and `release rollback --json` without `--yes`, without a release and
without `--input`.

**What `page check` looks at depends on the folder.** In a project that is not linked to a site it checks the files
there, in Docker. In a linked folder, with `--server` or when `FOLIWAKE_SERVER` is set, it checks the pages as the
server has them now, which somebody may have changed since your last `preview`. The link is in `.foliwake/`, which Git
ignores, so a fresh clone without that variable checks its own files; with `--json`, look for the line on stderr that
names a server. In a linked folder, run `foliwake dev` and ask for the page: one with an error answers 500 and lists the
problems, and `/_dev/diagnostics` lists those of all pages.

**Which blocks are there.** Read `components/<name>/<name>.json` and the examples beside it. `foliwake dev` shows them
rendered at `/_dev/blocks`. The commands `blocks new`, `blocks render` and `blocks schema` need the engine:
`blocks schema --print` prints the JSON Schema of a definition, and `blocks render` writes every example as HTML, with a
`manifest.json`.

**What a running site says about itself.** Live and preview hosts answer `/.well-known/foliwake.json`: the site's name,
its addresses and the versions of its contracts. A Cloudflare Worker does not name the preview there
([format](https://github.com/foliwake/foliwake/blob/main/docs/contracts/discovery.md)). It does not list pages.

**These docs for agents.** [docs.foliwake.org/llms.txt](https://docs.foliwake.org/llms.txt) lists these pages with a line
on each, and [sdk.foliwake.org/llms.txt](https://sdk.foliwake.org/llms.txt) those of the npm packages. Foliwake does not
write an `llms.txt` for your site.

## A working day {#a-working-day}

The site is `mytest` of the [quickstart](/guide/quickstart), and the agent works in a clone linked to it
(`foliwake site link mytest`) with the account from above. You asked for a page about watering.

**1. The agent writes the page**, `content/watering.md`, with the reference of a picture that does not exist yet, and
saves the picture as a draft of that name, `.foliwake/drafts/garden/can.png`:

```md
---
id: watering
path: /watering
title: Watering
authoring: blocks-v3
---

# Watering

Water in the morning, when the soil is cool.

![A green watering can beside a bed of beans](asset:garden/can)

:::note

### Not at noon

Drops on the leaves dry before they reach the roots.

:::
```

**2. It checks and looks.** `foliwake dev` shows the draft in its place:

```bash
foliwake dev --watch                 # in one terminal
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/watering    # in another: 200, or 500 for an error
```

**3. It sends the picture for review.** A preview takes pictures from Media only and refuses the page until the picture is
there (`CONTENT_ASSET_UNKNOWN`). The agent lists the drafts, and you look at them, on the computer that has the folder:

```bash
foliwake asset drafts                # the agent: which drafts are not in Media; exits 1 while there are any
foliwake asset review                # you: look, write the alt text and tags, choose
foliwake asset send --list batch.json --approved <the SHA-256 that the review shows>
```

`asset review` opens a page in your browser, writes the pictures you chose to `batch.json` and prints the last command. It
sends nothing itself. The first file in Media is a step without return for the site's storage: after it the storage can be
[neither moved nor reset](/reference/limitations#media-catalog).

**4. It makes a preview and compares:**

```bash
foliwake preview                     # prints the address and the release, sr_…
foliwake release diff
```

**5. It reports to you**: the address of the preview, what `release diff` said, every warning, and what it could not check.

**6. You publish** what you saw, from a folder that is linked to the site and with your own sign-in:

```bash
foliwake publish --expect sr_…       # lists the pages and asks
```

When somebody made another preview meanwhile, this is refused and nothing changes. In the dashboard, **Pages** does the
same. To take it back, `foliwake release rollback` goes one step back.

## What goes wrong, and how to see it {#what-goes-wrong}

- **The check passes, but it looked at old pages.** The folder is linked, and `page check` read the server's copy. It
  says so on stderr. Look at `foliwake dev`, or run `preview` first.
- **A block shows up as plain text, and no check says so.** The lines `:::name` and `:::` need a blank line before and
  after them, and the page needs an `authoring` that has blocks, such as `blocks-v3`, in its front matter or as the
  default in `site.yaml`.
- **A block that does not exist, or a link inside a block.** Agents guess from other systems. `BLOCKS_UNKNOWN` and
  `BLOCKS_INLINE_UNSUPPORTED` name the line and the blocks there are.
- **The agent changed a definition or a rule to make an error go away.** Look at the changes in `components/`,
  `templates/` and `site.yaml`, not only at the page.
- **The preview has more in it than the new page.** A site has one preview for everybody, and `foliwake preview` sends
  all of `content/`. Two agents on one site replace each other's preview, and an old clone sends old pages. Start from
  the present files; `release diff` lists every page that differs.
- **The look did not change.** `foliwake preview` sends the code of the last commit. Commit first.
- **A push to `main` went live by itself, with page edits too.** On a site with the workflows connected and
  `codeRelease: auto`, which is the default, merged code is released when the checks pass, with the current text of
  every live page. Protect the branch, or set [`codeRelease: manual`](/guide/code-rollout#automatic-or-by-hand).
- **`outcome` is `unknown`, or the exit code is 3.** Do not repeat the command. Look at `foliwake site status` first;
  with 3, the change is live, and `foliwake operation recover --wait` tries again to clear the cache. It can end with 3
  too, when the cache does not answer: repair that first. When it ends with 2, it has named a change that may go live:
  that yes is the person's.
- **A secret in a page, a commit or a chat.** Pass keys by the name of an environment variable, and do not paste the
  output of `--debug`, which can hold paths and secrets.
