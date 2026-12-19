# Large datasets

A page can read single records of a large table in the browser, without a database and without an API. The table is
one **indexed file** (`.fwix`): records sorted by key, with an index. Code on the page reads the index and then only the
blocks it needs, with byte-range requests, so a lookup costs a few kilobytes, not the file. The file is published with
the page like any data file: a release names it by its hash, and a rollback takes both back.

This page is a map. The details live in the pages it links.

## When to use it

- A table that is too large to ship to the browser as JSON, but whose records a visitor looks up by key: a catalogue,
  a register, statistics by place or date, the positions of a game.
- Data that changes with releases, not every minute. Prices, stock or anything per visitor belong in your own API.
- Data that everybody may have. A published file is public as a whole: anyone can copy it piece by piece.

## The steps

1. **Allow the kind on the site.** `"files": {"allow": ["indexed"]}` in the site entry, and raise
   `files.limits.indexed.maxBytes` for files over 100 MB.
   [Site settings](/reference/site-settings) · [data files](/guide/writing-content#data-files)
2. **Build the file** from CSV or JSONL with `foliwake index build`, under a dataset description that names the key and
   the fields. `foliwake index verify` checks a file on its own.
   [Indexed files](/guide/writing-content#data-files) · [CLI reference](/reference/cli)
3. **Store it.** A small file lives in the content folder or repository. A file over 64 MiB is uploaded with
   `foliwake asset add` and committed as a small pointer; the server checks every block first. Files over 64 MiB need
   an S3-compatible store.
   [Large files behind a pointer](/guide/writing-content#data-files) · [limitations](/reference/limitations)
4. **Link it from a page and read it in a block** with `@foliwake/client/indexed-file`: find the link with
   `dataLinks(block)`, open it with `openIndexedFile(url)`, then look records up by key.
   [Data files in a block](/guide/write-a-block#data-files) ·
   [`@foliwake/client`](https://sdk.foliwake.org/reference/)
5. **Preview, publish and deliver.** A file over 8 MiB is sent only in parts (one range of at most 2 MiB a request), on
   the site, its previews and in `foliwake dev`. Behind a Cloudflare Worker, deploy the Worker of the same version
   before you allow the kind.
   [Large indexed files](/guide/writing-content#large-indexed-files) ·
   [Cloudflare Worker](/guide/deploy-cloudflare-worker)

## A worked example

[Every Opening](https://showroom.foliwake.org/chess) in the showroom answers from one indexed file of 2.1 GB with ten
million chess games; the browser reads about 92 kB to open the board and 27 kB a move. Its guide,
[How it is made](https://github.com/foliwake/foliwake-showroom/blob/main/demos/chess/HOW-IT-IS-MADE.md), walks the same
steps on a 31 MB file you can build on your own computer: the builder, the dataset description, the upload, the block
that reads the records, and the numbers of each request.

## What to keep in mind

- **Public means public.** Range-only delivery stops one-click downloads, not copying. Publish only what everybody may
  have, and rate-limit in the CDN or proxy if copying matters. To offer a download, publish an export as its own file.
- **The release holds the version.** Rebuilding the file and publishing makes the page read the new one; rolling the
  site back makes it read the old one again.
- **What is not supported yet** is listed in the [limitations](/reference/limitations).
