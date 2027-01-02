# Blocks for members only

One page can have two versions: everybody reads the public one, and readers with a right of your site also get the
blocks you closed. Both are written in one document and have one address.

```markdown
:::invite {access=!club.read}

Members also see the answer.

:::

:::explanation {access=club.read}

### Show the explanation

Opening the aperture lets in more light at the same shutter speed.

:::
```

A guest gets the invitation and not a word of the explanation. A member gets the explanation in the page itself, with
no second request.

Foliwake decides by the right alone. Who your members are, and how they sign in, stays with your own system: you
connect it with a small module, the **provider**. An app that shows your pages inside itself can [ask for the full
version](#apps) instead.

::: warning What this does not do
A member can read a closed block in the source of the page before opening it. Do not use it for an exam where the
answer must stay hidden until a reader has answered.
:::

See it work first: [the example](https://github.com/foliwake/foliwake/tree/main/examples/reader-access) starts one page
in Docker and lets you be a guest, a reader and a member.

## Set it up {#set-up}

Do the steps in this order. Each one is safe alone.

### 1. Connect the provider {#provider}

The provider is a JavaScript module on the server. It needs Foliwake's own server (`foliwake server`, as the Docker
image runs it).

```js
// readers/provider.mjs
export default function readersOf(siteId) {
  if (siteId !== 'club') return null; // this site has no closed blocks

  return {
    async read({ headers, signal }) {
      const session = await verifySession(headers.cookie, { signal }); // your system
      if (!session) return { kind: 'session', state: 'guest', rights: [], validUntil: null };
      return {
        kind: 'session',
        state: 'signed-in',
        rights: session.isMember ? ['club.read'] : [],
        validUntil: session.expiresAt, // milliseconds since 1970
      };
    },
  };
}
```

Mount it read-only and name it by its absolute path:

```bash
docker run … -v ./readers:/readers:ro -e FOLIWAKE_READERS=/readers/provider.mjs …
```

`read` gets `{ site, method, url, headers, signal }` of each request for a page with closed blocks, and answers with a
session, or with `{ kind: 'unavailable' }` when it cannot know.

**A reader gets the full version only when everything is sure:** the session is `signed-in`, its `rights` name the right
of the page, and `validUntil` is a moment still to come. For anything else the page is the public one: an error, an
answer of another form, no answer within 2 seconds, rights without an end.

Things to know:

- The module is trusted code. It runs inside the server and can see whatever the server sees.
- Take the rights from your own records, never from something a browser can write, such as a role in a cookie.
- At most 500 requests of a site wait for it at once. Any more get the public page, and the log says so once. So with
  more than 500 waiting guests a member gets the public page too. Keep your module fast, and keep a limit for each
  address in your proxy.
- It only decides. Your sign-in page sets the cookie, on the host of the site.
- The server reads the module when it starts, and does not start when it cannot use it. Restart it after a change.
- When an answer cannot be used, the log of the server says so, with the page and the reason:
  `/camera-quiz: public version, the provider failed`. It does not repeat what your module threw, since that may hold a
  token. Log the details in the module.

### 2. Name the right {#right}

In `site.yaml` of the site's code:

```yaml
readers:
  right: club.read
```

Commit it and release this code before you mark the first block. A site has one right; its name is yours to choose:
lower-case words with dots, at most 64 characters.

### 3. Mark the blocks {#marks}

Put the mark at the end of the line that opens the block. It works for every [block of your site](/guide/write-a-block)
on pages with `authoring: blocks-v3`.

| Mark | Who gets the block |
|---|---|
| `{access=club.read}` | readers with the right |
| `{access=!club.read}` | everybody else, for an invitation that members do not need |

A mark that closes nothing stops the page, in a preview too. Otherwise a typing error would publish the block for
everybody. On a site with `readers` this holds for `{access=…}` anywhere in the source: in a sentence, on a heading or a
list item, in the front matter, and **in code too**. Nobody can tell whether a code fence above it was meant to end
where it does.

It also holds for what only looks like a mark, such as `access:club.read` behind the name of a block, or a letter of
another alphabet. In code such a mistake is only a warning, `ACCESS_MARK_AS_TEXT`, which names the line: look whether
the code above it has its closing line. Look at `?version=public` of the preview too, since no search knows every
mistake.

To write about a mark, put a backslash before its brace, outside code: `\{access=club.read}`. A whole line also needs
one before its colons, `\:::note`. A site with `readers` cannot show a mark in code. This page can, because its site has
none.

Text of a Google Docs document or of Drupal takes no marks, in no font. Keep a page with closed blocks in Markdown.

The name of the right alone is an ordinary word in your text. Behind the name of a block it is refused, so do not give
the right the name of a variant or an argument of your blocks.

A word that begins with `{access` at the end of an opening line is reserved on every site, also without `readers`.

## Look at both versions {#preview}

A preview with a password shows the full version. Add `?version=public` to its address to see what a guest gets. A
preview without a password shows the public version only.

**Who leaves your team keeps an open preview for up to 12 hours.** A browser that was let in by the dashboard holds a
cookie for that long, also after the account was removed, and it shows the closed blocks of previews. A restart
of the server ends it at once.

The comparison of a page in the dashboard shows both texts of both sides, and the right when it changes. So you see a
change in a closed block before you publish it.

Publishing and rolling back always move both versions and the right together. A membership that begins or ends needs no
publication.

::: warning A rollback opens what was open
A release from before you closed a block has its text for everybody. Going back to that release publishes the text again,
without a question. Close the block in the pages you go back to, or publish a correction instead of a rollback.
:::

## Blocks that open on a click {#disclosure}

A block can be a native `<details>`. It opens without JavaScript and without a request:

```json
{
  "details": "title",
  "fields": [
    { "name": "title", "type": "heading", "level": 3 },
    { "name": "text", "type": "text", "max": null }
  ]
}
```

`details` names the first field of the block. It must be a heading that occurs exactly once, and becomes the line the
reader clicks.

## What stays public {#public}

- The title, the description, the page image, the search data and the sitemap of a page come from its public version.
- **Pictures of closed blocks open for whoever has their address.** Only the text is closed.
- The names of the blocks on a page are public, because the page loads their styles.

[Everything that is not possible yet](/reference/limitations#closed-blocks) is in the list of limitations.

## Show the full version in your own app {#apps}

Your app may have its own members and show pages of Foliwake inside itself. Then it needs no provider. It checks the
member, and asks Foliwake for the full version of one page with a **grant**: a note, signed by your app, that is good
for that page and one minute.

Foliwake answers with the full page or with an error. It never sends the public page instead, so a member is not told to
join by mistake.

### 1. Make a key pair

The command is in [service token key pair](/guide/deploy-cloudflare-worker#service-token-key-pair). Give it a name for
this use, such as `club-app-2027-01`. The private key goes into the secrets of your app. Foliwake gets the public one.
Make one pair for each environment.

### 2. Give Foliwake the public key

`club` is the ID of your site, and `issuer` is a name for your app:

```sh
FOLIWAKE_READER_KEYS='{"club":{"issuer":"club-app","keys":[{"kty":"EC","crv":"P-256","x":"…","y":"…","kid":"club-app-2027-01"}]}}'
```

With `foliwake docker`, add this line to the instance's `.env`, above the block `managed by foliwake docker`, and run
`foliwake docker update`. A `restart` does not read the file again. With plain Docker, give it with `-e`. The server
does not start with a value that it cannot use, and says what is wrong. Name each site once: of a site that is named
twice only the last entry counts, and a key that you believe removed may still be the one in use.

### 3. Sign a grant for each request

Any JOSE library can do it. In JavaScript with `jose`:

```js
import { SignJWT, importJWK } from 'jose';

const key = await importJWK(JSON.parse(process.env.CLUB_READER_KEY), 'ES256');

async function readFullPage(path) {
  // path is the address you ask for, such as /lessons/aperture.plain.html
  const grant = await new SignJWT({ path, right: 'club.read' })
    .setProtectedHeader({ alg: 'ES256', kid: 'club-app-2027-01', typ: 'JWT' })
    .setIssuer('club-app')
    .setAudience('reader:live:club')
    .setIssuedAt()
    .setExpirationTime('60s')
    .sign(key);
  const answer = await fetch(`https://www.example.com${path}`, {
    headers: { 'X-Foliwake-Grant': grant },
    cache: 'no-store',
    redirect: 'manual',
  });
  const result = answer.headers.get('X-Foliwake-Grant-Result');
  if (answer.status === 200 && (result === 'full' || result === 'single')) return answer.text();
  throw new Error(`The full page did not come: ${answer.status} ${result ?? 'without a result'}`);
}
```

| Answer | What it means |
|---|---|
| `200`, `full` | The page with the closed blocks |
| `200`, `single` | The page has no closed blocks, so everybody gets this one |
| `403`, `refused` | The grant is wrong: the key, the site, the path or the time. The server's log says which |
| `403`, `other-right` | The page is closed by another right. Sign the new name after you [changed the right](#change-right) |
| `200` without a result | **Not the full page.** An older server, a site without keys, or a cache or proxy between you answered |

Rules for your app:

- **Check the member first, for each page.** Foliwake trusts the grant and does not know who reads.
- **Never keep the answer in a cache that several readers share**, also not in the cache of your framework. Send it on
  with `Cache-Control: private, no-store`.
- Show an error and let the member try again when the page did not come. Do not show the public page in its place.
- Never send a grant to a browser, and never put it in an address.

The exact form is in the
[contract](https://github.com/foliwake/foliwake/blob/main/docs/contracts/reader-access.md#7-grants-an-application-server-asks-for-the-full-version).

### Keep grants out of logs {#grant-logs}

Foliwake never logs a grant. Your proxy may. Caddy hides `Authorization` and `Cookie` in its access log, but not a
header it does not know. Take it out:

```text
log {
  format filter {
    request>headers>X-Foliwake-Grant delete
  }
}
```

The Varnish rules that Foliwake writes pass such requests to the server and store no answer. Any other cache or CDN in
front must do the same. Varnish keeps the headers of recent requests in its own log in memory.

### Change a key, or remove a stolen one {#grant-keys}

To change it: list the old and the new key in `FOLIWAKE_READER_KEYS` and recreate the server, let the app sign with the
new one, then remove the old key and recreate the server again. Each time the server is away for some seconds.

**When a private key was stolen**, take its public key out of the setting and recreate the server at once. Until then
its holder can read every closed page of the site. From that moment its grants are refused.

## Use another right {#change-right}

The right is in three places: your membership system and its provider, the code, and the marks in the pages. Foliwake
changes the last two together. It never changes the first, so begin there: a provider that only knows the old right
would give every member the public version.

An app that [asks with grants](#apps) signs the name too. Deploy it with step 7, and give it the old name again after a
rollback. Until the names agree its members get an error.

1. Give the new right, in your membership system, to the members who should have it. Let the provider name both rights
   for as long as the change takes, each for the members who hold it: `rights: ['club.read', 'club.gold']`. Restart the
   server, which reads the module only when it starts. Nothing changes for your readers yet.
2. Change `readers.right` in `site.yaml` and every mark.
3. Commit `site.yaml`, with any other change of the code. Code is prepared from a commit, and refused while the files of
   the code have changes that are not committed.
4. Prepare the code: `foliwake code prepare`.
5. For pages from a synced source: `foliwake source sync --source <id> --code <code release>`.
6. Build every page for it: `foliwake migration prepare <code release>`. Look at the preview.
7. Release both: `foliwake migration commit --expect <preview>@<code release>`. From that moment the new right counts.
8. When you are sure that you will not go back, take the old right out of the provider and restart the server.

`foliwake release rollback` brings back the earlier pages and the earlier right. It does not change your provider: until
step 8 that one still names the old right. After step 8, give the old right back and restart the server **before** the
rollback.

When the marks were written before the code with `readers` was released, [connect the provider](#provider) first, and
then use steps 3 to 7.

## Caches {#caches}

Live answers with two versions are `Cache-Control: private, no-store`, for guests too, and have no ETag. Browsers,
Varnish and other proxies that follow these headers keep no copy. All other pages are cached as before, and your provider
is never asked for them.

When you close a block of a page that is live already, its old public copy stays in a cache until the publication has
cleared it there. Foliwake clears the page and its `.plain.html` in the caches you connected to the site (Varnish,
Cloudflare), right after the release went live; for that moment, or while a cache cannot be reached, it can still answer
with the old page. It does not reach browsers that hold a copy, search engines, or any cache that it does not know: clear
those yourself, and treat a text that was public as known.
