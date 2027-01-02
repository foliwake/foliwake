---
name: foliwake-authoring
description: >-
  Writes and fixes Foliwake pages (Markdown with front matter, sections and `:::name` blocks) and site blocks
  (`components/<name>/` definition JSON, CSS, block-kit JavaScript, examples) so that `foliwake page check` passes.
  Use when writing or editing Foliwake pages, sections or blocks, block definitions or block code, block examples,
  or when fixing `page check`, `foliwake dev` or preview errors such as BLOCKS_*, SECTION_*, CONTENT_* or
  MARKDOWN_BLOCK_*.
---

# Foliwake pages and blocks

Foliwake turns Markdown pages into plain HTML. A **page** is a `.md` file with front matter. A **block** is a folder
`components/<name>/` of the site's code: a definition `<name>.json` (its fields), a stylesheet, optional JavaScript
and examples. Authors write a block on a page as `:::name` … `:::`; the engine binds the Markdown inside to the
block's fields and reports content that does not fit instead of guessing.

The engine is strict on purpose. Do not work around an error by changing a definition, a check or the content's
meaning; fix the content, or report the conflict.

## Before you write

1. Read the site's own `AGENTS.md` or `README.md` if there is one: site rules win over this skill.
2. List the blocks that exist: `components/*/*.json`. Read the definition of every block you use, and its
   `<name>.example.md`. Never invent a block name, a variant or a field.
3. Check `site.yaml` (`authoring` default, `chrome`), `foliwake.config.json` (`mappings` may give `path`) and
   `templates/*/*.json` (a template may allow only some blocks).
4. Look at an existing page of the same kind and copy its shape. Public examples of a whole site: the
   [café site][cafe] and the showroom's [kitchen-notes demo][kitchen-notes] (pages, blocks, `AGENTS.md`).

## Write a page

```markdown
---
id: watering
path: /watering
title: Watering
authoring: blocks-v3
---

# Watering

Water in the morning, when the soil is cool.

---

## Before you start

:::steps

- Fill the can.
- Check the soil with a finger.

:::
```

- `id` (lowercase words joined by `-`), `path` and `title` are required, unless a path mapping gives `path`.
- Exactly one `#` heading per page.
- `authoring: blocks-v3` (in front matter, or as the default in `site.yaml`) turns on blocks and sections.
- A line `---` alone, outside a block, starts a new section.

Details: [references/pages.md](references/pages.md).

## The rules that bite

1. **Markers.** `:::name` (or `:::name word` for a variant) and the closing `:::` are each alone on a line, at
   column 1, with a blank line before and after. Close every block. Blocks never nest.
2. **Binding is by order and kind.** Each Markdown element inside a block fills the next field that accepts its kind:
   `##`/`###`/`####` heading, paragraph, bullet list, task list (`- [ ]`/`- [x]`), block quote, a paragraph that is
   exactly one image. Write them in the order of `fields` in the definition. Nothing else may be inside a block:
   no tables, numbered lists, code blocks or raw HTML. A heading is always a real title, never only a marker that
   tells two fields apart.
3. **Fields hold plain inline text.** Text, bold, italic, inline code, references (`` `kind:value` ``,
   `[text](kind:value)`) and images inside text (not in heading fields). **No ordinary links** in a block: put the
   link outside the block, or use a reference kind of the site that renders links.
4. **One paragraph per list item.** No nested lists, no second paragraph, no blank lines between items.
5. **Repeated items and free content are not available yet.** There is no syntax for a block made of repeated
   groups (cards with several fields each) or for arbitrary Markdown inside a block. Do not invent one, and do not
   invent a plain-text pattern for code to parse: use a documented one only as its label says. See "Repeated items
   and free content (planned)" in the references for what works today.
6. **Images** are relative paths to raster files (`.jpg .png .gif .webp .avif`) inside the content folder, with a
   description in the brackets. `![ ](…)` (a space) marks a decorative image. No remote URLs. An SVG is shown only from
   the media catalog (`asset:<path>`).
7. **Check every change** with `foliwake page check`. The result must be `0 error(s)`; fix the warnings too unless
   the person you work for accepts them.

## Write or change a block

1. Start from the closest existing block of the site (copy the folder, rename every file and selector) and use
   the site's tokens. `foliwake blocks new <name> --example [--js]` gives a generic block instead (a boxed note, a
   Hide/Show toggle) and writes git-ignored `.foliwake/schemas/` and `.foliwake/types/`; replace what is generic.
2. Define the fields in `<name>.json` in the order authors write them. Keep the `$schema` line.
3. Style it in `<name>.css` under `@layer blocks` and `[data-component="<name>"]`; select fields by `data-field`.
4. Add behaviour in `<name>.js` with `defineBlock` from `@foliwake/block-kit`. The page must stay readable without
   JavaScript. A block works inside its root; reaching outside it needs a stated page-level purpose and listeners
   removed with the block (blocks.md, "Blocks that reach outside their root").
5. Write `<name>.example.md`: one example per way the block is used.
6. Run `foliwake page check` and look at the block on `/_dev/blocks` in `foliwake dev --watch`.

One block does one job. A definition error breaks every block of the site (`BLOCKS_PACK_MISSING` on every page),
and a changed definition changes every page that uses the block: say so when you change one.

Details: [references/blocks.md](references/blocks.md).

## Check, preview, stop

```bash
foliwake page check          # every page and block example; exit 1 on errors
foliwake dev --watch         # http://127.0.0.1:3000/, block catalog at /_dev/blocks
```

A message reads `file:line:column severity CODE block field: message`, often with a `fix:` line. A block whose
content does not fit usually gets only its first problem reported: fix it and run `page check` again until clean.

Preview, publishing and code releases change what reviewers or visitors see. Do not publish, unpublish, roll back
or release code unless the person you work for asked for that exact step. Details and what else not to do:
[references/workflow.md](references/workflow.md).

## Common errors

| Code | Usual cause | Fix |
| --- | --- | --- |
| `BLOCKS_UNKNOWN` | A misspelled or missing block | Use a name from `components/` (the fix lists them) |
| `BLOCKS_CONTENT_UNEXPECTED` | Wrong order, a missing required field, a table, a loose list | Match the definition |
| `BLOCKS_INLINE_UNSUPPORTED` | A link (or an image in a heading field) | Move the link out of the block |
| `BLOCKS_VARIANT_UNKNOWN` | A word after `:::name` the block does not have | Use a variant from `variants` |
| `BLOCKS_ITEMS_COUNT` | Too few or too many list items | Respect `minItems`/`maxItems` |
| `MARKDOWN_BLOCK_UNCLOSED` / `_NESTED` | A missing `:::` | Close each block before the next |
| `SECTION_METADATA_*` | `:::section-metadata` not first, or its markers glued to text | See pages.md |
| `CONTENT_H1_COUNT` | No `#` heading, or two | Exactly one |
| `CONTENT_IMAGE_ALT_MISSING` | `![](…)` | Describe the picture, or `![ ](…)` |
| `BLOCKS_PACK_MISSING` / `BLOCKS_PACK_*` | An invalid definition somewhere | Fix the JSON the first message names |

The full list with fixes is in [references/pages.md](references/pages.md#read-and-fix-page-check-messages).

[cafe]: https://github.com/foliwake/foliwake-cafe
[kitchen-notes]: https://github.com/foliwake/foliwake-showroom/tree/main/demos/kitchen-notes
