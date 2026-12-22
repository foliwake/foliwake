# Write a block

A block is a folder `components/<name>/` of the site's code: its fields (`<name>.json`),
its styles and, optionally, its JavaScript.
Authors write it on a page as `:::name` … `:::`.

How to write one — the definition, field types, styles, block-kit (`@foliwake/block-kit`), React in blocks
and examples — is on the SDK docs site:
**[Write a block](https://sdk.foliwake.org/blocks/write-a-block.html)**.
To start a site's code, see [Start a site's code](https://sdk.foliwake.org/blocks/start.html).

## Data files in a block {#data-files}

A link to a [data file](/guide/writing-content#data-files) reaches a block as an ordinary `<a>`. Its `href` has a
different shape in development and on the published site:

```html
<!-- foliwake dev -->
<a href="/media/data/troops.geojson" type="application/geo+json"
   data-file="geojson" data-file-name="troops.geojson">Army</a>

<!-- preview and live: the address is the hash of the file's bytes -->
<a href="/media/3e28c835….geojson" type="application/geo+json"
   data-file="geojson" data-file-name="troops.geojson">Army</a>
```

Use `href` only to load the file. To tell files apart, read `data-file-name`: the file's own name, without its
folder, the same in both. A block that takes the name from the `href` works in `foliwake dev` and breaks once the
page is published.

```js
export default function init(root) {
  const links = [...root.querySelectorAll('a[data-file]')];
  const army = links.find((link) => link.dataset.fileName === 'troops.geojson');
  if (army) fetch(army.href).then((response) => response.json());
}
```

- The name is plain text an author chose: it can hold spaces, quotes and any script. Compare it or show it with
  `textContent`; do not build HTML or a selector from it.
- To find the link of a value an author wrote as a path (`./audio/en/baths.mp3`), compare its last part, decoded
  (`decodeURIComponent`) if authors write `%20`.
- Two files in different folders can have the same name. Give such files different names, or tell them apart by the
  link's `title`.
- For a [large file behind a pointer](/guide/writing-content#data-files) the name is the file's
  (`chapter-1.mp3`), not the pointer's.
- A path with a control character (a tab or a line break, also escaped as `%0D`) is refused, so a name never has one.

<a id="after-an-upgrade"></a>
**After an engine upgrade, publish the pages with data links again.** Pages published by an engine without
`data-file-name` do not get it by themselves. `foliwake page changes` compares sources, not the engine, so it shows
these pages as `unchanged`, and `foliwake page changes --changed` omits them. Publish them by page ID even when that
list is empty, before you release a block that needs the attribute.

## With the Foliwake CLI

- `foliwake blocks new <name>` writes a new block (`--js`, `--react`, `--example`); it never replaces files.
- `foliwake blocks schema` writes the definition schema to `.foliwake/schemas/block-1.schema.json`.
  Run it again after updating the engine.
- `foliwake dev` serves the kit, renders the block catalog and writes per-block types to `.foliwake/types/`.
- The engine adds block-kit to every code release (`/code/<release>/_foliwake/block-kit.js`),
  so each release keeps the kit it was prepared with.

See the [CLI reference](/reference/cli) and [Block examples and Storybook](/guide/block-examples).

AI coding agents can load the skill
[`skills/foliwake-authoring`](https://github.com/foliwake/foliwake/tree/main/skills/foliwake-authoring) of the
engine repository: the rules of pages and blocks in a form an agent reads before it writes them.
