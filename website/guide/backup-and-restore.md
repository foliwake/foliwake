# Backup and restore

A backup of Foliwake is one file. With that file, and a computer with Docker, you bring a lost server back. This page is
for the person who runs the server [installed with `foliwake docker`](/guide/docker-installation).

The five things to do:

1. [Look at what is in a backup](#what-is-in-it), and what is not.
2. [Make one now](#make-one).
3. [Make one every night](#every-night).
4. [Keep a copy somewhere else](#keep-a-copy-somewhere-else), encrypted.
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
computer, only the data is saved. The command says so, but does not fail. (With `--include` it refuses instead.) This
prints two lines when the settings are there; put in the path that `backup` printed:

```sh
tar -tzf ~/foliwake.tar.gz | grep -xF -e .backup-snapshots/.instance/.env -e .backup-snapshots/.instance/compose.yaml
```

When it does not: update an instance with an older image and make the backup again. When the settings are on another
computer, make the backup there. If you have to rely on archives of the data alone, keep a copy of `.env` yourself.

## Every night

Foliwake has no timer of its own. A small script and `cron` do it, on Linux or a Mac. It makes the backup, checks that the
settings are in it, encrypts it, sends it away, and only then deletes what is older than two weeks. It needs
[age](https://age-encryption.org) and the public key from the [next section](#keep-a-copy-somewhere-else).

Save it as `~/foliwake-backup.sh`, with your instance, your files, your key and your other place:

```sh
#!/bin/sh
set -eu
umask 077
PATH=/usr/local/bin:/usr/bin:/bin

instance=foliwake
key=age1…                                  # your whole public key
folder="$HOME/foliwake-backups/$instance"  # for this instance alone
file="$folder/$instance-$(date +%Y-%m-%d-%H%M%S).tar.gz"

mkdir -p "$folder"
foliwake docker backup "$instance" --out "$file" --include /etc/caddy/Caddyfile

# The whole archive can be read, and the settings are in it.
tar -tzf "$file" > "$folder/contents.txt"
grep -qxF .backup-snapshots/.instance/.env "$folder/contents.txt"
grep -qxF .backup-snapshots/.instance/compose.yaml "$folder/contents.txt"

age -r "$key" -o "$file.age" "$file"
scp "$file.age" backup@other.example.com:foliwake/

find "$folder" -name '*.tar.gz*' -mtime +14 -delete
echo "$(date): $file is ready"
```

`PATH` must have the folders of `foliwake`, `node`, `docker` and `age`: `which foliwake node docker age` prints them. Leave
`--include` out when you have nothing to take along. The `scp` line is an example: any command will do that fails when the
copy did not arrive, and that asks for no password. The script stops at the first thing that fails, and deletes nothing then. It deletes only here, not
in the other place.

Run it once by hand with `sh ~/foliwake-backup.sh`. Then, as the same user, `crontab -e` and this line:

```text
30 3 * * * /bin/sh "$HOME/foliwake-backup.sh" >> "$HOME/foliwake-backup.log" 2>&1
```

Make a backup every night even when nobody published: accounts, settings and the state of the sources change too. And look
at the date of the newest file now and then, because nothing tells you when the job stopped working.

The backups that `foliwake docker update` makes are in another folder,
`~/.config/foliwake/docker/<name>/backups/`. They stay until you delete them.

## Keep a copy somewhere else

A backup on the server is lost with the server. Copy it to another place, encrypted.

**Once, on your own computer**, not on the server:

```sh
age-keygen -o foliwake-backup-key.txt      # prints the public key, age1…
```

- The **public key** (`age1…`, the whole line) goes into the script on the server. It can only encrypt.
- The **private key** is the file. Keep it in your password manager and in one more place, never on the server. Whoever has
  it can read every copy. **When it is lost, nobody can read any copy**, and nobody can help.

Send only the `.age` files to the other place: another computer, or a bucket at another provider than the one of your
sites. Best is a place where the server can add files and not delete them, so that somebody who breaks into the server
cannot remove your backups too.

## Bring a lost server back

You need a computer with Docker (Compose 2.24 or newer) and Node.js 22.22 or newer, the command (`npm install -g @foliwake/cli`), a
backup and, when it is encrypted, your private key. **Do not run `foliwake docker install` first.**

**1. Make sure that the old server does not run.** Two servers must not publish into the same bucket.

**2. Decrypt the copy** where you keep the private key, not on the new server. In a new private folder:

```sh
umask 077
mkdir foliwake-restore &&
  age -d -i foliwake-backup-key.txt -o foliwake-restore/foliwake.tar.gz foliwake-2026-12-30-033000.tar.gz.age
```

When the folder exists already, take another name. When `age` reports an error, delete the new `foliwake.tar.gz` and take
another copy. Then bring the archive to the new server over a
private way, such as `scp`, and keep it readable for your user alone (`chmod 600`).

**3. Restore it.** On a computer that has nothing of this instance:

```sh
foliwake docker restore --from ./foliwake.tar.gz
```

The name, the data and the settings come from the archive, and the image that ran is downloaded. No server is started. An
image you built yourself, or one that is not `ghcr.io/foliwake/foliwake`, must be named: `--image <image>`. If the archive
has the data alone, see [below](#only-the-data).

**4. Read the settings** in `~/.config/foliwake/docker/<name>/.env`: addresses, ports, storage. The files that you took
along with `--include` are in `include/host/` beside it. `compose.yaml` is made again from the template of the command, as
every update does: changes made in it by hand are not kept.

**5. Compare with the storage.** This changes nothing:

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

**6. Start it when every site is the same, or newer for a reason you know**, and point your proxy and your DNS to the new computer:

```sh
foliwake docker start
```

The server stays on the image it had. `restore` printed the command that follows new versions again. Then delete the
decrypted archive in both places.

### Only the data

An archive without settings cannot make an instance. Install one with the settings you have kept, stop it, and put the data
into it. Go on only when each command succeeded:

```sh
foliwake docker install foliwake            # with your addresses and storage
foliwake docker stop foliwake
foliwake docker restore foliwake --from ./foliwake.tar.gz --replace
foliwake docker compare foliwake
```

Read what `compare` says as in step 5, and only then: `foliwake docker start foliwake`.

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

Read what `compare` says as in step 5, and only then: `foliwake docker start`.

`--replace` deletes the present data for good. The archive is checked first, and you type the name of the instance; without
a terminal the command needs `--yes`. The present settings and image stay. **A bucket does not go back:** its pages stay as
they are now, and are newer than the restored data when something was published since. To go back to an older version of a
site, use **History** in the dashboard instead.

## Check a copy once a month

A backup that nobody ever restored is a hope. Once a month, on **another computer**, such as your laptop, with Docker of
its own. Look first that these commands do not reach your real server:

```sh
echo "$DOCKER_HOST $DOCKER_CONTEXT"                               # empty
docker context inspect --format '{{.Endpoints.docker.Host}}'     # unix://… or npipe://…, on this computer
foliwake docker list                                             # no instance of this name
```

1. Take the newest copy from the other place, not from the server, and [decrypt it](#bring-a-lost-server-back). This proves
   that the copy arrives there and that you have the right key.
2. `foliwake docker restore --from ./foliwake.tar.gz`
3. `foliwake docker compare`. "The bucket is newer" is normal here when somebody published since.
4. **Do not start it.** It has the keys of your real server: it would work on the same buckets, sources and caches.
5. Only when step 2 made this instance: `foliwake docker remove <name> --delete-data`. It asks for the name, and also
   removes the settings. `foliwake docker list` must not show it any more, not even as "data only". Then delete the
   decrypted archive.

## Questions

**Why is it so large?** Most of it is what the sources delivered in the last weeks, each site's code with its Git history,
and, without a bucket, the pages and media. Foliwake removes old source files after a sync by the
[setting `snapshots`](/guide/configuration-storage#snapshots), 30 days by default, but not those of a paused source.
This shows what would go, and what each reason keeps; `--apply` removes it:

```sh
foliwake docker exec -- source gc --site mysite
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

**Can I use it to move to another server?** Yes. Make the backup, stop the old server for good, and follow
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
