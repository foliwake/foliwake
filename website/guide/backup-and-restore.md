# Backup and restore

A backup of Foliwake is one file. With that file, and a computer with Docker, you bring a lost server back. This page is
for the person who runs the server [installed with `foliwake docker`](/guide/docker-installation).

The five things to do:

1. [Look at what is in a backup](#what-is-in-it), and what is not.
2. [Make one now](#make-one).
3. [Set up a bucket](#a-copy-every-night-in-a-bucket) for encrypted copies.
4. [Send one every night](#every-night).
5. [Check a copy once a month](#check-a-copy-once-a-month).

[Bring a lost server back](#bring-a-lost-server-back) has the steps for the day you need it.

## What is in it

| In the backup | Not in the backup |
| --- | --- |
| Accounts, organisations, the settings of every site | An S3 or R2 bucket: the pages, pictures and releases in it |
| The state of each site: its history, its drafts, what its sources last delivered | The sources themselves: Google Drive, Git, Drupal |
| Stored credentials and generated secrets | A proxy, its certificates, your DNS |
| Pages, media and releases of sites that are stored **in the instance's own folder** | Caches, which the server fills again |
| Each site's code checkout | |
| The instance's `.env` and `compose.yaml`, with the storage keys | |
| The name and digest of the image that ran | The image itself: it is downloaded again |
| The files you name with `--include` | |

**Where are your pages?** The dashboard says it for each site under **Settings › Storage**. A site in the instance's own
folder is in the backup, with everything. The pages of a site in S3 or R2 are in the bucket: back that up with your
provider as well. The archive knows which release is live, and holds the keys of the bucket, but not its pages.

## Make one

```sh
foliwake docker backup
```

The server keeps running. The archive goes to `~/.config/foliwake/docker/<name>/backups/<name>-<time>.tar.gz`, or to a new
file that you name with `--out`. Several instances on one computer: `foliwake docker backup staging`.

Take along what else this server needs, for example the settings of your proxy:

```sh
foliwake docker backup --include /etc/caddy/Caddyfile
```

Name these files **each time**: no later backup takes them along by itself, nor does the one of an update. A database that
is in use cannot be included; include a finished dump of it.

::: warning The archive holds secrets
Whoever has it has the storage keys, the credentials of your sources and the secret behind every sign-in. It is written
for your user alone (0600), and it is **not encrypted**.
:::

`foliwake docker update` makes the same backup by itself before it changes the image, unless you tell it `--no-backup`.

**Does it have the settings?** With an older image, or when `.env` or `compose.yaml` of the instance is not on this
computer, only the data is saved. The command then says so and ends with exit code 1. (With `--include` it refuses
instead.) To look into an archive yourself; this prints two lines when the settings are there:

```sh
tar -tzf ~/foliwake.tar.gz | grep -xF -e .backup-snapshots/.instance/.env -e .backup-snapshots/.instance/compose.yaml
```

When it does not: update an instance with an older image and make the backup again. When the settings are on another
computer, make the backup there. If you have to rely on archives of the data alone, keep a copy of `.env` yourself.

## A copy every night, in a bucket {#a-copy-every-night-in-a-bucket}

A backup on the server is lost with the server. Foliwake can encrypt it and keep it in a bucket of its own, at R2, S3 or
another service. It needs a newer image and command than `@foliwake/cli` 0.30.0. On Windows, use WSL.

**1. Make the keys**, on your own computer, never on the server. [How](/guide/docker-installation#backup-bucket): one
command makes two pairs.

- The **public keys** (`age1…`) go to the server. They can only encrypt.
- The **private keys** are the two files. Keep them in your password manager and in one more place. Whoever has one can read
  every copy. **When both are lost, nobody can read any copy**, and nobody can help.

**2. Make the bucket**, at another provider than the one of your sites if you can, with a key for this bucket alone, a lock
and rules that remove old copies. [What to set at R2, S3 and B2](/guide/docker-installation#backup-bucket). Foliwake
itself never deletes a copy.

**3. Tell the server**, and send the first copy:

```sh
foliwake docker backup-setup              # asks for the bucket, its key and the public keys, and tries them
foliwake docker backup --to-remote        # makes a backup, encrypts it, sends it, reads it back
foliwake docker backup-status             # when the last good copy was made
```

`backup-setup` writes `~/.config/foliwake/docker/<name>/backup.env`. **Keep a copy of this file with your private keys**:
together they bring a server back, and nothing else is needed.

### Every night

```sh
foliwake docker backup-timer
```

This prints a systemd timer and a line for `cron`, with the right paths for this computer. It installs nothing: put in
the one you use, as the same user. After a night when the computer was off, systemd catches up and `cron` does not.

The printed command keeps the newest archives on the server too, with `--keep-local`. It deletes an older one only when its
copy was sent and read back then; it does not look whether the copy is still in the bucket. Archives of a night that failed stay, and each run says how many there are.

Send one every night even when nobody published: accounts, settings and the state of the sources change too. Nobody is told
when the nights stop working, so let your monitoring watch the exit code of the nightly job, and run
`foliwake docker backup-status --bucket`. That one asks the bucket whether the last good copy is still there, and ends with
exit code 1 when it is not, or when it is older than 30 hours. Without `--bucket` it tells only what this computer knows.

### Without a bucket

Run `foliwake docker backup` every night with `cron` and take the archive away by yourself, encrypted. Its exit code is 1
when the settings are not in it. Old archives stay in `~/.config/foliwake/docker/<name>/backups/` until you delete them,
also those that `foliwake docker update` made.

## Bring a lost server back

You need a computer with Docker (Compose 2.24 or newer) and Node.js 22.22 or newer, the command (`npm install -g @foliwake/cli`),
and either an archive, or `backup.env` and one private key. **Do not run `foliwake docker install` first.**

**1. Make sure that the old server does not run.** Two servers must not publish into the same bucket.

Docker has to run on this computer itself. Make the two files private: `chmod 600 backup.env foliwake-backup-key.txt`. The
command refuses a `backup.env` that others can read; it does not look at the key file.

**2. Restore it.** On a computer that has nothing of this instance, from the bucket:

```sh
foliwake docker restore --from-remote ./backup.env --identity ./foliwake-backup-key.txt
```

It takes the last good copy. When the bucket has no record of one, it takes the newest by its name, which perhaps nobody
ever checked, and says so. With `--replace --yes` it then refuses until `--copy` names one. `--copy <name>` takes another one, by its full name in the bucket. The private key is only
read, and the decrypted archive is deleted at the end. When the server runs again, delete the key from this computer.

Or from an archive that you have:

```sh
foliwake docker restore --from ./foliwake.tar.gz
```

The name, the data and the settings come from the archive, and the image that ran is downloaded. No server is started. An
image you built yourself, or one that is not `ghcr.io/foliwake/foliwake`, must be named: `--image <image>`. With `--from-remote`
name only an image you trust: it gets the private key and the keys of the bucket. If the archive
has the data alone, see [below](#only-the-data).

**3. Read the settings** in `~/.config/foliwake/docker/<name>/.env`: addresses, ports, storage. The files that you took
along with `--include` are in `include/host/` beside it. `compose.yaml` is made again from the template of the command, as
every update does: changes made in it by hand are not kept.

**4. Compare with the storage.** This changes nothing:

```sh
foliwake docker compare
```

It says for each site whether the storage has the live and the preview release that the restored server knows. It does not
look at the files of a release. The exit code is 1 when anything differs or cannot be read.

| It says | What it can mean | What to do |
| --- | --- | --- |
| the same | The backup and the storage name the same release | Go on |
| the bucket is **newer** | Most often: somebody published after the backup. Also: the backup knows no release of this site | Use a newer backup, if there is one. Without it visitors keep the newer pages, but the server may refuse to sync, preview or publish that site (`SOURCE_STATE_STALE`) |
| the bucket is **older**, or has **another** release | It may not be the right bucket, it may be empty, or it was itself restored from an old copy | Do not start. Find out which it is first |
| it could not be read | A key is missing or wrong, the bucket is gone, or the storage does not answer | Do not start. Correct a key in `.env` and compare again. On a server that was here before the restore, a plain start does not read a changed `.env`: use `foliwake docker update --pull missing` instead of `start` |

Look in your provider's console before you change a bucket, and never put an old copy over one that has pages: it may be
the newer of the two. The address of a site's bucket is in the restored data, not in `.env`.

**5. Start it when every site is the same, or newer for a reason you know**, at first where nobody else
reaches it. Without a proxy and DNS a server with `FOLIWAKE_BIND=0.0.0.0` in `.env` can still be opened by its address: set
`127.0.0.1` there, or close the port in the firewall.

```sh
foliwake docker start
```

**6. Look who may sign in.** The accounts are those of the backup. A person you removed since, or a key you revoked since,
works again. Look at **Members** and at `foliwake account keys list --server http://localhost:<port>`, so that you
ask the restored server and not another one, and take away again what has to go. Then point your
proxy and your DNS to the new computer.

The server stays on the image it had. `restore` printed the command that follows new versions again.

**7. Take up the nightly copies again.** A restored server does not send copies by itself, so that a trial on another
computer never writes into your bucket. Run `foliwake docker backup-setup`, then `foliwake docker backup --to-remote`, look at
`foliwake docker backup-status`, put the lines of `foliwake docker backup-timer` in, and set up your monitoring again.

### Only the data

An archive without settings cannot make an instance. Install one with the settings you have kept, stop it, and put the data
into it. Go on only when each command succeeded:

```sh
foliwake docker install foliwake            # with your addresses and storage
foliwake docker stop foliwake
foliwake docker restore foliwake --from ./foliwake.tar.gz --replace
foliwake docker compare foliwake
```

Read what `compare` says as in step 4, and only then: `foliwake docker start foliwake`.

### Go back to an older state on the same server

First save the present state, and go on only when that succeeded:

```sh
foliwake docker backup
```

Then the restore. Continue only when each command succeeds. If the restore fails or is cancelled, do not rely on `compare` to
tell you whether the backup was restored: run the restore again.

```sh
foliwake docker stop
foliwake docker restore --from ./foliwake.tar.gz --replace
foliwake docker compare
```

Read what `compare` says as in step 4, and only then: `foliwake docker start`.

`--replace` deletes the present data for good. The archive is checked first, and you type the name of the instance; without
a terminal the command needs `--yes`. The present settings and image stay. **A bucket does not go back:** its pages stay as
they are now, and are newer than the restored data when something was published since. To go back to an older version of a
site, use **History** in the dashboard instead.

## Check a copy once a month

A backup that nobody ever restored is a hope. Once a month, on **another computer**, such as your laptop, with Docker of
its own. Look first that these commands do not reach your real server:

```sh
trial="$(mktemp -d)" && export FOLIWAKE_CONFIG_DIR="$trial"      # settings of their own, for this window alone
echo "$FOLIWAKE_CONFIG_DIR"                                      # a new folder; when it is empty, stop here
echo "$DOCKER_HOST $DOCKER_CONTEXT"                               # empty
docker context inspect --format '{{.Endpoints.docker.Host}}'     # unix://… or npipe://…, on this computer
foliwake docker list                                             # no instance of this name
```

Do all of it in this one window: the new folder for settings keeps the clean-up away from settings that this computer has of
a real server.

1. Take `backup.env` and a private key from the place where you keep them, not from the server. This proves that you have
   the right ones.
2. `foliwake docker restore --from-remote ./backup.env --identity ./foliwake-backup-key.txt`
3. `foliwake docker compare`. "The bucket is newer" is normal here when somebody published since.
4. **Do not start it.** It has the keys of your real server: it would work on the same buckets, sources and caches.
5. Only when step 2 made this instance: `foliwake docker remove <name> --delete-data`. It asks for the name, and also
   removes the settings. `foliwake docker list` must not show it any more, not even as "data only". Then delete the
   key and `backup.env` from this computer.

## Questions

**Why is it so large?** Most of it is what the sources delivered in the last weeks, each site's code with its Git history,
and, without a bucket, the pages and media. Foliwake removes old source files after a sync by the
[setting `snapshots`](/guide/configuration-storage#snapshots), 30 days by default, but not those of a paused source.
This shows what would go, and what each reason keeps; `--apply` removes it:

```sh
foliwake docker exec -- source gc --site mysite
```

A server with months of history also has a large state database. This shows what the lists of old operations hold, and
changes nothing. With `--site <id> --apply` it [removes the old ones](/guide/configuration-storage#operation-details) of a
site, after a question. Make a backup before that: only a backup from before brings the lists back. Later backups can
be smaller, for they do not copy the free space inside a database:

```sh
foliwake docker exec -- operation gc
```

**How much room does it need?** While a backup is made, the archive also lies inside Docker, with a copy of each database. A
restore keeps a private copy of the archive, and with `--replace` the old and the new data are both there for a moment.

**Does it matter when I make it?** Hardly. The archive is one moment of the server: when something was published or changed
while it was copied, the copy is made again, at most 5 times in all and within an hour. On a server that is always busy it can fail, and says
what was in the way. It also fails when the server restarts meanwhile. (In an archive
of the data alone each database is whole, but they may be of slightly different moments: make that one between
publications.)

**It stopped and names a link, a socket, a pipe or a device.** An archive cannot keep those, nor a link that is absolute or
leaves the data. Remove what is named, or make it a relative link to a place inside the data. A link in a site's checkout
comes from its repository: change it there too. An update stops for the same reason, and the server goes on with its image.
You can save the volume in another way and use `foliwake docker update --no-backup`.

**Another command is running.** For one instance `backup`, `restore`, `update`, `start` and the other commands that change
something run one at a time. The second is refused and names the first. `docker stop`, another user, another settings
folder, another computer that manages the same Docker, and Docker used by hand are not seen.

**A restore was stopped halfway.** The command says what it left. On a new computer that is normally nothing. When it names
a helper container `<name>-data-…` that it could not remove, remove that one (`docker rm -f -v …`). When it names a volume,
look with `docker volume inspect …` whose it is before you touch it: it may belong to something else. With `--replace`, run the same command again **before** you start
the server, with the same image or a newer one. After `kill -9` a folder `.restore-…` in `~/.config/foliwake/docker/` can
hold a copy of the archive: delete it.

**It says that the image is too old.** This happens on a new computer with a backup that `foliwake docker update` made while it
left an old version. Download a new image and name it: `docker pull ghcr.io/foliwake/foliwake:main`, then restore with
`--image ghcr.io/foliwake/foliwake:main`. The restored `.env` still names the old image, which cannot compare either: write
the new one after `FOLIWAKE_IMAGE=` there before you go on.

**Can I use it to move to another server?** Yes. Tell everybody to stop, take the server from your proxy, and make the backup when nothing runs any more: what is
changed after it is lost. Then stop the old server for good, and follow
[the steps for a lost server](#bring-a-lost-server-back). A bucket stays where it is.

**I run the image without `foliwake docker`.** The engine does the work itself: `foliwake data backup` and
`foliwake data restore` in the [CLI reference](/reference/cli). With the volume `foliwake` of a plain `docker run`, and a new
file name each time, because this command writes over an old one:

```sh
docker run --rm --user 0 -v foliwake:/data -v "$PWD":/backup ghcr.io/foliwake/foliwake:main \
  data backup --out "/backup/foliwake-$(date +%Y-%m-%d-%H%M%S).tar.gz"
```

This saves the data alone. Keep the settings you start the container with yourself. Stop the server before
`data restore --from … --replace`.

What does not work yet is in the [limitations](/reference/limitations).
