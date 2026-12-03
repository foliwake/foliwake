# Write a block

A block is a folder `components/<name>/` of the site's code: its fields (`<name>.json`),
its styles and, optionally, its JavaScript.
Authors write it on a page as `:::name` … `:::`.

How to write one — the definition, field types, styles, block-kit (`@foliwake/block-kit`), React in blocks
and examples — is on the SDK docs site:
**[Write a block](https://sdk.foliwake.org/blocks/write-a-block.html)**.
To start a site's code, see [Start a site's code](https://sdk.foliwake.org/blocks/start.html).

## With the Foliwake CLI

- `foliwake blocks new <name>` writes a new block (`--js`, `--react`, `--example`); it never replaces files.
- `foliwake blocks schema` writes the definition schema to `.foliwake/schemas/block-1.schema.json`.
  Run it again after updating the engine.
- `foliwake dev` serves the kit, renders the block catalog and writes per-block types to `.foliwake/types/`.
- The engine adds block-kit to every code release (`/code/<release>/_foliwake/block-kit.js`),
  so each release keeps the kit it was prepared with.

See the [CLI reference](/reference/cli) and [Block examples and Storybook](/guide/block-examples).
