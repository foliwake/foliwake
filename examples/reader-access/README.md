# One page, two versions

A photography club has a quiz page. Everybody reads the question. Members also get three closed blocks: the answer, what
stays sharp, and a note from the instructor. It is one document, one address, and the standard Foliwake image with a
local volume. Nothing else runs: no cloud service, proxy or database.

The guide is [Blocks for members only](../../website/guide/closed-blocks.md).

## Try it

You need Docker and Node.js 22.22 or newer. Run the commands from the root of the repository.

```bash
node examples/reader-access/demo.mjs up
```

This builds the image from this checkout. The first time takes some minutes; later, Docker repeats only the steps whose
files changed. Then open
<http://readers.live.localhost:18580/camera-quiz>: you are a guest.

```bash
node examples/reader-access/demo.mjs role member
```

This gives you a link that works once. Your browser is now a member's: the same address has the three blocks in the
page. They open on a click, without a script and without another request.

`up` also prints the preview for authors, with its password. It shows the full version; `?version=public` at the end of
the address shows what a guest gets.

| Command | What it does |
|---|---|
| `demo.mjs role reader` | Signed in, but without the right: the same page as a guest |
| `demo.mjs role guest` | Ends every session. Load the page again |
| `demo.mjs check` | Goes through the list below, in a container of its own |
| `demo.mjs down` | Removes the container and its volume |

## The files

| File | What it is |
|---|---|
| `site/content/camera-quiz.md` | The page, with its marks `{access=club.read}` |
| `site/site.yaml` | Names the right |
| `site/components/` | The blocks. `explanation` is a native `<details>` |
| `readers/provider.mjs` | The **test** provider: it says which session holds which right |

**Never connect the test provider to a real site.** It makes a member of whoever can run `demo.mjs`. Write your own with
the same shape, which asks the system that knows your members.

The browser only holds a random session ID, in a cookie that no script can read. The sessions live in the memory of the
server, so a restart ends them. `demo.mjs` reaches the provider through a socket file inside the container.

## What `check` goes through

It needs the packages of the repository (`pnpm install`) and Google Chrome. It builds an image of its own from this
checkout, `reader-access-demo-check`, so it never tests older code. The last line names the commit it was built from, and
says when the checkout had uncommitted changes.

- guest, member, guest and back, at the page and its `.plain.html`, with GET and HEAD;
- conditional requests, invented roles and unknown sessions;
- in a browser: one request for the document, and none within a second after the blocks open, with JavaScript and
  without;
- an edit of the closed text only, and another right: preview, publication and rollback;
- the last closed block taken out, and brought back by a rollback;
- a misspelled mark, sign-out, a membership that ends, and a provider that fails;
- the log of the server: no session and no closed text.

## Settings

| Variable | Default | |
|---|---|---|
| `FOLIWAKE_DEMO_PORT` | `18580` | The port on 127.0.0.1. `check` uses the next one |
