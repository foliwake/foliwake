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
| Which image ran | |
| The files you name with `--include` | |

**Where are your pages?** An instance installed without `--storage s3` keeps them in its own folder, so one backup has
everything. With S3 or R2 they are in the bucket. Back the bucket up with your provider as well: the archive knows which
release is live, but does not hold its pages. The keys of the bucket are in the archive.

## Make one

```sh
foliwake docker backup
```

The server keeps running. The archive goes to `~/.config/foliwake/docker/<name>/backups/<name>-<time>.tar.gz`, or to the
file you name with `--out`. Several instances on one computer: `foliwake docker backup staging`.

Take along what else this server needs, for example the settings of your proxy:

```sh
foliwake docker backup --include /etc/caddy/Caddyfile
```

A database that is in use cannot be included; include a finished dump of it.

::: warning The archive holds secrets
Whoever has it has the storage keys, the credentials of your sources and the secret behind every sign-in. It is written
for your user alone (0600), and it is **not encrypted**.
:::

`foliwake docker update` makes the same backup by itself before it changes the image, unless you tell it `--no-backup`.

An instance with an older image can only save its data. The command then says that the settings are not in the archive:
update the instance, and make the backup again.

## Every night

Foliwake has no timer of its own. On Linux or a Mac, `crontab -e` and one line; `which foliwake` prints the path to use:

```text
30 3 * * * /usr/local/bin/foliwake docker backup foliwake >> "$HOME/foliwake-backup.log" 2>&1
```

Cron knows few folders. When the log says that `node` or `docker` was not found, put a line
`PATH=/usr/local/bin:/usr/bin:/bin` with their folders above it.

Old archives stay until you delete them. To keep two weeks, and to delete only after a new backup succeeded, use this line
instead:

```text
30 3 * * * /usr/local/bin/foliwake docker backup foliwake >> "$HOME/foliwake-backup.log" 2>&1 && find "$HOME/.config/foliwake/docker/foliwake/backups" -name 'foliwake-*.tar.gz' -mtime +14 -delete
```

The backups that `foliwake docker update` made are in the same folder and go with them.

Make one every night even when nobody published: accounts, settings and drafts change too. And look at the date of the
newest file now and then, because nothing tells you when the job stopped working.

## Keep a copy somewhere else

A backup on the server is lost with the server. Copy it to another place, and encrypt it first. One way is
[age](https://age-encryption.org), a small program for exactly this.

**Once, on your own computer**, not on the server:

```sh
age-keygen -o foliwake-backup-key.txt      # prints the public key, age1…
```

- The **public key** (`age1…`) goes to the server. It can only encrypt.
- The **private key** is the file. Keep it in your password manager and in one more place, never on the server. Whoever has
  it can read every copy. **When it is lost, nobody can read any copy**, and nobody can help.

**On the server**, after each backup:

```sh
age -r age1… -o foliwake-<time>.tar.gz.age foliwake-<time>.tar.gz
```

Send the `.age` file to where you keep such things: another computer, or a bucket at another provider than the one of your
sites. Best is a place where the server can add files and not delete them, so that somebody who breaks into the server
cannot remove your backups too.

## Bring a lost server back

You need a computer with Docker, the [`foliwake` command](/guide/docker-installation), a backup and, when it is encrypted,
your private key.

**1. Make sure that the old server does not run.** Two servers must not publish into the same bucket.

**2. Decrypt the copy**, when it is encrypted:

```sh
age -d -i foliwake-backup-key.txt -o foliwake.tar.gz foliwake-<time>.tar.gz.age
```

**3. Restore it.** On a computer that has nothing of this instance, the file is enough:

```sh
foliwake docker restore --from ./foliwake.tar.gz
```

The name, the data, the settings and the exact image come from the archive. No server is started. The command prints the
next steps, which are these:

**4. Read the settings** in `~/.config/foliwake/docker/<name>/.env`: addresses, ports, storage. The files that you took
along with `--include` are in `include/host/` beside it.

**5. Compare with the storage.** This changes nothing:

```sh
foliwake docker compare
```

It says for each site whether the storage has the live and the preview release that the restored server knows.
"The bucket is newer" means that somebody published after the backup. Visitors see the newer pages, but the server may
refuse to sync, preview or publish that site (`SOURCE_STATE_STALE`). Use a newer backup, if there is one.

**6. Start it**, and point your proxy and your DNS to the new computer:

```sh
foliwake docker start
```

The server stays on the image it had. `restore` printed the command that follows new versions again. Then delete the
decrypted archive, or keep it private.

### Go back to an older state on the same server

```sh
foliwake docker stop
foliwake docker restore --from ./foliwake.tar.gz --replace
foliwake docker compare
foliwake docker start
```

`--replace` deletes the present data for good and asks you to type the name of the instance. Make a backup of it first.
The present settings stay, and those in the archive are not used. To take them too, remove the instance with its data
(`foliwake docker remove <name> --delete-data`; its backups stay) and restore as for a lost server.

## Check a copy once a month

A backup that nobody ever restored is a hope. Once a month, on **another computer** with Docker, such as your laptop:

1. Take the newest copy from the other place, not from the server, and decrypt it. This proves that the copy arrives there
   and that you have the right key.
2. `foliwake docker restore --from ./foliwake.tar.gz`
3. `foliwake docker compare`
4. **Do not start it when your sites are in a bucket:** it would work on the same bucket as your real server. When they are
   in the instance's own folder you can start it and open a page.
5. `foliwake docker remove <name> --delete-data`, on this other computer, and delete its settings folder
   `~/.config/foliwake/docker/<name>` and the decrypted archive: all of them hold secrets.

## Questions

**Why is it so large?** Most of it is what the sources delivered in the last weeks, each site's code with its Git history,
and, without a bucket, the pages and media. Foliwake removes old source files after a sync by the
[setting `snapshots`](/guide/configuration-storage#snapshots), 30 days by default, but not those of a paused source.
This shows what would go, and what each reason keeps; `--apply` removes it:

```sh
foliwake docker exec -- source gc --site <site>
```

**How much room does it need?** While it is made, the archive also lies inside Docker, with a copy of each database. A
restore keeps a private copy of the archive, and with `--replace` the old and the new data are both there for a moment.

**Does it matter when I make it?** No. The archive is one moment of the server: when something was published or changed
while it was copied, the copy is made again, at most 5 times. On a server that is always busy it can fail and says what
was in the way; try a quieter hour.

**It stopped and names a link, a socket or a pipe.** An archive cannot keep a link that leaves the data, or a socket or
pipe. Remove what is named, or make it a relative link to a place inside the data. A link in a site's checkout comes
from its repository: change it there too. An update stops for the same reason, and the server goes on with its image. You
can save the volume in another way and use `foliwake docker update --no-backup`.

**Another command is running.** For one instance `backup`, `restore`, `update` and the other commands that change
something run one at a time. The second is refused and names the first. This does not see another computer that manages
the same Docker, nor Docker used by hand.

**A restore was stopped halfway.** On a new computer nothing is left; run it again. With `--replace` the command says whether
the data was touched; run the same command again before you start the server.

**It says that the image is too old.** Name a newer one: `--image ghcr.io/foliwake/foliwake:main`. This happens with a
backup that `foliwake docker update` made while it left an old version.

**Can I use it to move to another server?** Yes. Stop the old server, make the backup, and follow
[the steps for a lost server](#bring-a-lost-server-back). A bucket stays where it is.

**I run the image without `foliwake docker`.** The engine does the work itself: `foliwake data backup` and
`foliwake data restore` in the [CLI reference](/reference/cli). With the volume `foliwake` of a plain `docker run`:

```sh
docker run --rm --user 0 -v foliwake:/data -v "$PWD":/backup ghcr.io/foliwake/foliwake:main \
  data backup --out /backup/foliwake.tar.gz
```

This saves the data alone. Keep the settings you start the container with yourself.

What does not work yet is in the [limitations](/reference/limitations).
