# Versions and updates

Which engine a server runs, how it learns of a newer one, and exactly what it asks for that. The engine never updates
itself, and the dashboard has no button for it: `foliwake docker update` does it, when you decide.

::: tip There is no numbered release yet
Until the first one, the check below finds nothing and says nothing.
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
- **In the account menu**: whether the server checks, and when it did.

**When it can be missing.** The dashboard knows what the last check that worked found. When later checks fail, it still
shows that, and says how old it is. After 14 days without a check that worked it is forgotten, a security warning too;
a line in the rail then says since when nothing is known. No warning is therefore not a proof that no security release
is missing.

What it advises depends on the image in the settings of the instance (`FOLIWAKE_IMAGE` in `.env`):

| The server follows | What the dashboard says |
| --- | --- |
| `:latest` | The command `foliwake docker update <instance>`. It installs the image that `:latest` names at that moment, and makes a backup first, without external buckets. |
| a line, such as `:1.2` | The same command when that line has a newer release. Going to another line is your decision: read the notes. |
| `:main` | That the server follows development, and that its build does not contain the release. |
| an exact release, `sha-…` or a digest | What the server is pinned to. No command. |
| an image of your own, or a server without `foliwake docker` | Only that a release exists. Foliwake cannot compare it, so it also gives **no security warning**. Look at the [releases](https://github.com/foliwake/foliwake/releases) yourself. |

## The request {#request}

The server asks GitHub for one public file, the list of releases. The first time is 10 to 60 minutes after its start,
then once a day. A server that starts again asks no sooner than a day after its last request. This is all it sends:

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
- The whole request has 5 seconds, and the answer at most 64 KiB. A wrong or an older list is not used.
- The answer and the time of the request are kept in the file `.engine-updates.json` of the data folder. An answer that
  no later check confirmed is forgotten after 14 days.
- When the check fails, nothing else changes. The log has one line, and the account menu says since when.
- Your browser asks GitHub for nothing until you open the notes. `foliwake dev` and `foliwake admin` never ask.

The `foliwake` command from npm has a check of its own, for its own version.

## Turn the check off {#turn-off}

Set `FOLIWAKE_NO_UPDATE_CHECK=1`. Then the server makes no such request at all, and the account menu says that the check
is off.

- **With `foliwake docker`**: add the line `FOLIWAKE_NO_UPDATE_CHECK=1` to the instance's `.env`, above the managed
  block, and run `foliwake docker update`. It makes the container anew, with a newer image if there is one. A `restart`
  does not read the file again.
- **With Compose by hand** (`deploy/docker/compose.yaml`): set the variable where you run `docker compose up -d`.
- **With `docker run`**: add `-e FOLIWAKE_NO_UPDATE_CHECK=1`.

Without the check nobody tells you of a security release. Watch the
[releases](https://github.com/foliwake/foliwake/releases) on GitHub instead (**Watch** › **Custom** › **Releases**).
