# Versions and updates

Which engine a server runs, how it learns of a newer one, and exactly what it asks for that. The engine never updates
itself, and the dashboard has no button for it: `foliwake docker update` does it, when you decide.

::: tip There is no numbered release yet
Until the first one, the check below finds none, and the dashboard says `No newer engine release as of …`.
:::

## Which engine runs

The account menu of the dashboard, the first line of the server's log and `foliwake --version` in the container name it.
See [which engine runs](/guide/operate#engine-version). The engine and the `foliwake` command from npm have numbers of
their own.

## What the dashboard tells you {#notice}

Only accounts with authority over the installation see any of this.

- **A newer engine**: a quiet line at the foot of the rail, with the date, the notes, and whether there are breaking
  changes. **About this server** under it opens the advice.
- **A security release that your engine does not contain**: a warning above every screen. Nobody can close it.

The line always says how old this is. The date is the one of GitHub's last good answer:

- `Engine 1.2.3 … is available … As of 3 Jan 09:31.`
- `No newer engine release as of 3 Jan 09:31.`
- `Nothing known of newer engines since 3 Jan 09:31.` No check has worked for 14 days, so the last answer is forgotten,
  a security warning too. It also says this after a restart that lost the answer of the last check
  ([the request](#request)).
- `Nothing known of newer engines yet.` No check has worked so far.
- `The check for newer engines is off.`
- `The news about newer engines cannot be read now.` The dashboard got no usable answer from your server.

What it advises depends on the image in the settings of the instance (`FOLIWAKE_IMAGE` in `.env`):

| The server follows | What the dashboard says |
| --- | --- |
| `:latest` | The command `foliwake docker update <instance>`. It installs the image that `:latest` names at that moment, and makes a backup first, without external buckets. |
| a line, such as `:1.2` | The same command when that line has a newer release. Going to another line is your decision: read the notes. |
| `:main` | That the server follows development, and that its build does not contain the release. |
| an exact release, `sha-…` or a digest | What the server is pinned to. No command. |
| an image of your own, or a server without `foliwake docker` | Only that a release exists. Foliwake cannot compare it, so it also gives **no security warning**. Look at the [releases](https://github.com/foliwake/foliwake/releases) yourself. |

## Updating settings readers

A release of the site code can need a *reader level*: the lowest version of the settings format that a server or
Worker must understand to show it. The engine asks every listener for its level before such code goes live.

1. List the direct addresses of additional origins, Workers and reserves for each channel in
   [`FOLIWAKE_REDIRECT_ORIGINS`](/guide/redirects#delivery-setup). Allow the same HEAD request as for redirects.
2. Update the read broker before the delivery Worker. Update every serving replica, including preview and
   reserve origins, and the publishing server before using new settings.
3. Retry a refused change after updating or reconnecting the named listener. Today's releases need at most
   level 1 and skip this check. Older engines can still return `503` on an unfamiliar key in `site.yaml`.

If a listener cannot confirm the required level, publication or preview stops with `CODE_SETTINGS_UNSUPPORTED`.
Branch selection or bootstrap reports `BRANCH_SETTINGS_UNSUPPORTED` if the branch manager or a preview listener
cannot read the settings. Check the named listener and its reported level before retrying.
`BRANCH_CODE_INVALID` means the stored code record is damaged. Verify the record against its release ID.

**Before downgrading**, resolve pending writes and recovery on the newer engine. Return live, preview and every
branch to code the older version reads. Check for pending migrations and deployments that could restore newer
settings before switching any replica back.

## Updates that need your hand {#by-hand}

Most updates need nothing from you. These do, when your site uses what they change:

| Since | Who | What to do |
| --- | --- | --- |
| 1 January 2027 | Sites that add [`languages`](/reference/site-settings#languages) to `site.yaml` | Update the server first, and with a Cloudflare Worker the broker and the delivery Worker. An engine from before answers `503` for **every page** while code with the lines is live, and refuses to prepare it. **Before you go back to an older engine**, make code without the lines live, and let none wait in preview: the older publisher refuses a preview with such code too (`CODE_RELEASE_INVALID`). |
| 1 January 2027 | Sites with a file `robots.txt` at the root of their code repository | The file is part of the site code now. One that is **not committed** refuses `code prepare` until you commit or remove it (`CODE_INPUTS_DIRTY`). A committed one is [served at `/robots.txt`](/guide/sitemap#robots-txt) from the next code release on; it must be UTF-8 text of at most 500 KiB. |
| 1 January 2027 | Sites with `sitemap` in `query.yaml` and in the site's entry of `foliwake.config.json` | The site has **no sitemap** after the update until its code asks for the new one, and code with the old line is refused. Prepare the code first, and release it right after the update: [the steps](/guide/sitemap#move). **Before you go back to an older server**, make code without `sitemap` in `site.yaml` live on the newer one, and let none wait in preview: an engine from before 31 December 2026 answers `503` for every page with such code ([the way back](/guide/sitemap#go-back)). |

## The request {#request}

The server asks GitHub for one public file, the list of releases. The first time is 10 to 60 minutes after its start,
then once a day. This is all it sends:

```http
GET /foliwake/foliwake/releases/latest/download/releases.json HTTP/1.1
User-Agent: foliwake
Accept-Encoding: identity
Connection: close
Host: github.com
```

- **It says nothing about your installation**: no version, no name, no site, no number that could be recognised. GitHub
  sees the address the request comes from, as it does when you pull the image. Foliwake's makers receive nothing.
- GitHub answers with a redirect to its download host, and the same headers go there. At most three redirects are
  followed, only over HTTPS and only to `github.com`, `release-assets.githubusercontent.com` and
  `objects.githubusercontent.com`.
- The whole request has 5 seconds, and the answer at most 64 KiB. A list with anything wrong in it is not used.
- The time of the request and the last good answer are kept in the file `.engine-updates.json` of the data folder, so a
  server that starts again asks no sooner than a day after its last request. A restored backup brings back the file as
  it was then.
- When that file cannot be written, the log says so. The server then asks once after each start, and once a day while it
  runs. What it learns is lost when it stops. If the file could still take the time of the request but not the answer,
  a server that starts again waits for the day to pass. Until then it still names a newer release that it knew before,
  but it does not repeat that there is none: it says `Nothing known of newer engines since …`.
- When the check fails, nothing else changes, and the log has one line.
- Your browser asks GitHub for nothing until you open the notes. `foliwake dev` and `foliwake admin` never ask.

The `foliwake` command from npm has a check of its own, for its own version.

## Turn the check off {#turn-off}

Set `FOLIWAKE_NO_UPDATE_CHECK=1`. Then the server makes no such request at all, and the dashboard says that the check is
off.

- **With `foliwake docker`**: add the line `FOLIWAKE_NO_UPDATE_CHECK=1` to the instance's `.env`, above the managed
  block, and run `foliwake docker update`. It makes the container anew, with a newer image if there is one. A `restart`
  does not read the file again.
- **With Compose by hand** (`deploy/docker/compose.yaml`): set the variable where you run `docker compose up -d`.
- **With `docker run`**: add `-e FOLIWAKE_NO_UPDATE_CHECK=1`.

Without the check nobody tells you of a security release. Watch the
[releases](https://github.com/foliwake/foliwake/releases) on GitHub instead (**Watch** › **Custom** › **Releases**).
