# Pages: the Markdown authors write

Sources of truth in the engine repository: `docs/contracts/content-components.md` (§2 front matter, §3 Markdown,
§4.7 site blocks, §4.8 sections, §5 links and images, §7 diagnostics), `website/guide/writing-content.md` and
`website/guide/templates.md`. When this file and the contract disagree, the contract wins.

## Contents

- [Where pages live](#where-pages-live)
- [Front matter](#front-matter)
- [The page body](#the-page-body)
- [Sections](#sections)
- [Blocks in Markdown](#blocks-in-markdown)
- [How content binds to a block's fields](#how-content-binds-to-a-blocks-fields)
- [Links and references](#links-and-references)
- [Images and data files](#images-and-data-files)
- [Repeated items and free content (planned)](#repeated-items-and-free-content-planned)
- [Read and fix page check messages](#read-and-fix-page-check-messages)

## Where pages live

Every `*.md` file under the content root (`content/` in a project made by `foliwake create`, or the `root` of the
site's `local-markdown` source in `foliwake.config.json`) is a page. Files and folders starting with `.` are
skipped. A file is UTF-8, at most 1 MiB.

## Front matter

A page starts with a `---` line, YAML `key: value` lines and a closing `---` line.

| Key | Required | Rule |
| --- | --- | --- |
| `id` | yes | Lowercase letters and digits in words joined by `-` (`watering-basics`), at most 64. Stable: never change it |
| `path` | yes, unless a path mapping gives it | `/` or `/words/like_this-or-this`: lowercase, no trailing `/`, no extension |
| `title` | yes | The document `<title>`; not shown in the body |
| `description` | no | `<meta name="description">` |
| `lang` | no | A language tag (`en`, `ru`, `en-GB`) |
| `template` | no | A page template of the site code (`templates/<name>/<name>.json`) |
| `authoring` | no | The dialect: `blocks-v3` for new pages (below) |

- Values are not converted: `id: 42` is a number and an error. Quote it: `id: "42"`.
- Any other key of the form `[a-z][a-z0-9_]*` is a **page field**: one line of text or a list of them (`country: ge`,
  `subtopics: [a, b]`). The engine does not render them; site code, templates and reference tables may read them.
  `image` names the page's link-preview picture.
- **Path mappings.** If the source in `foliwake.config.json` has `mappings`, a rule may give the page its `path`
  (and other keys) from the file name. Then do not write `path`: a written one wins and warns
  (`CONTENT_PATH_OVERRIDES_MAPPING`). A file no rule matches is `SOURCE_PATH_UNMAPPED`.
- Reserved path prefixes (`/media`, `/components`, `/scripts`, `/styles`, `/code`, `/references`, `/_dev`, …) are
  refused. Two pages with the same `id` or `path` are both errors.

**Dialects.** `authoring: blocks-v3` gives a page site blocks and sections. `site.yaml` may set it as the site's
default (`authoring: blocks-v3`); front matter overrides it. Starter projects set no default, so each page names it.
`blocks-v2` has blocks but no sections (`---` is a horizontal rule there). Do not change the dialect of an existing
page without asking: it changes what `---` means.

## The page body

CommonMark plus GFM pipe tables: headings, paragraphs, emphasis, inline code, links, images, lists, block quotes,
code blocks, horizontal rules, tables.

- Exactly one `#` heading (`CONTENT_H1_COUNT`). Do not skip a level (`#` then `###` warns
  `CONTENT_HEADING_SKIP`). `page check` does not look at the heading fields of site blocks for this, so choose
  their level yourself to fit the outline: a block with a `###` title belongs under a `##` heading.
- `{#id}` after a space at the end of a heading gives it an `id` (`## Start {#start}`); IDs are unique per page.
- Raw HTML is an error (`CONTENT_RAW_HTML`). Write `&lt;b&gt;` to show the characters.
- A table row with the wrong number of cells warns and is padded or cut. Tables are not allowed inside blocks.

## Sections

On a `blocks-v3` page, a line that is exactly `---`, outside any block, separates sections. Each section becomes
`<section data-section>` in the HTML. `***` and `___` stay horizontal rules. A paragraph directly followed by `---`
would be a Setext heading: leave a blank line before `---` (`SECTION_SETEXT_HEADING` warns).

Everything in a section that is not a block is **default content**: ordinary Markdown (prose, headings, lists,
tables, links, images). Put links, tables and numbered lists there, not in blocks.

A section may start with `:::section-metadata`, its first child. Its markers are separate lines with blank lines
around them; between them is one paragraph of `key: value` lines, read literally (no Markdown, no YAML):

```markdown
---

:::section-metadata

style: intro dark
id: start

:::

## Start here

Text of the section.
```

- `style` is words; it becomes `data-section-style="intro dark"`. `id` becomes the section's `id` and shares one
  namespace with heading anchors. Other keys (`[a-z][a-z0-9-]*`) become `data-section-<key>`.
- At most 20 keys, values one line of at most 200 characters.
- The first section of a page starts at the top, so metadata for it would have to come before the `#` heading;
  usually metadata follows a `---`.
- Errors: `SECTION_METADATA_POSITION` (not first in its section), `SECTION_METADATA_MALFORMED` (markers glued to the
  text), `SECTION_METADATA_ONLY` (a section with metadata and nothing else). An empty section (`---` at the start,
  the end, or twice in a row) warns `SECTION_EMPTY` and is dropped.

## Blocks in Markdown

```markdown
:::note

### Remember

The title is optional.

:::
```

- The opening line is `:::` and the block name, optionally a space and **one word**: `:::cafe-hero small`. The word
  is a variant listed in the definition's `variants`, or the block's `argument` (checked by its `pattern`). A word
  the block does not take is `BLOCKS_VARIANT_UNKNOWN`. A bare `:::name` works for a block without `variants` or
  `argument`, and for one whose `variants` include `""`.
- The closing line is `:::` alone.
- Both markers are paragraphs of their own: column 1, blank line before and after.
- No block inside a block (`MARKDOWN_BLOCK_NESTED`). Two blocks may follow each other directly.
- A block must be in the site's code (`BLOCKS_UNKNOWN` lists the ones that exist) and, on a page with a `template`,
  allowed by it (`TEMPLATE_BLOCK`).
- A Markdown viewer shows the markers as text; use `foliwake dev` to see the page.

## How content binds to a block's fields

The definition lists fields in order. Each top-level Markdown element inside the block is one token, and the engine
assigns tokens to fields in that order. A field with `min: 0` may be left out; a field with `max` other than 1 takes
several tokens of its kind in a row. The definition is checked to bind any content in only one way.

| Field type | Write | Notes |
| --- | --- | --- |
| `heading` | `##`, `###` or `####`, the level the field's `level` says | ATX form only (`##`), not underlined |
| `text` | a paragraph | |
| `list` | a bullet list `- item` | Not numbered; `minItems`/`maxItems` count the items |
| `choices` | a task list `- [ ] wrong` / `- [x] right` | Answer IDs, right-answer rules below |
| `quote` | a block quote `> …` of paragraphs | |
| `image` | a paragraph that is exactly one image `![alt](path "caption")` | The title in quotes is the caption |

What a field may hold **today**:

- Inline content: text, **bold**, *italic*, `code`, references (`` `kind:value` ``, `[text](kind:value)`), and
  images among the text. Heading fields take no images.
- **No ordinary links** (`[text](/page)`, `https://…`): `BLOCKS_INLINE_UNSUPPORTED`. Put the link after the block,
  or use a reference kind that renders a link (next section).
- **One paragraph per list item**, no nested lists. A blank line between items makes the list loose, which no field
  reads (`BLOCKS_CONTENT_UNEXPECTED`).
- No tables, numbered lists, code blocks, horizontal rules or raw HTML inside a block.
- A heading field is a real title of the page outline. Do not write a heading only to mark which field comes next
  (a `### yes` that titles nothing); see blocks.md, "Design rules".
- Plain text that follows a pattern (`Servings: 4`, `Name: amount`) is read by code only where the block's label
  asks for it: write it exactly so, and never make up a pattern of your own.
- An empty field (only spaces) is `BLOCKS_FIELD_EMPTY`.

An example from the [café site][cafe]'s menu (block `cafe-tabs`: a `level: 2` heading, then a list). Bold and italic
are inline content the block's code styles; the line stays one paragraph:

```markdown
:::cafe-tabs

## Coffee

- **Espresso** *2.80* Double shot, our house blend.
- **Flat white** *4.20* Double ristretto, whole or oat milk.

:::
```

**Choices.** `[x]` marks a right answer. `{#id}` at the end of an answer names it (a letter, then letters, digits,
`_`, `-`): all answers have one or none (`BLOCKS_OPTION_ID_MISSING`), unless the field says `ids: required` or
`forbidden`. The field's `correct` sets the rule per variant: `exactly-one`, `at-least-one` or `any`
(`BLOCKS_CORRECT_COUNT`). A `choices` field needs at least two answers unless it says otherwise.

```markdown
:::quiz

### Which file defines the fields of a block?

- [ ] `styles/styles.css` {#styles}
- [x] `components/<name>/<name>.json` {#definition}
- [ ] `content/index.md` {#page}

The definition lists the fields in order, each with its type.

:::
```

If the field has `itemQuote`, an answer may have one block quote **directly** under it, indented, with no blank
line: the reason that answer is right or wrong.

```markdown
- [ ] Only dry soil further on {#a1}
  > The soil stays wet there.
- [x] Wet on both sides {#a2}
```

**Images in fields.** An `image` field is its own paragraph. An image inside a sentence stays text:
`Fill the can ![A small can.](./images/can.png) to the line.` Block code reads such a field through its element,
not through `fields` (see blocks.md).

## Links and references

In default content, links work as in any Markdown: `/path`, `../relative`, `#anchor`, `https:`, `mailto:`, `tel:`.
A root path that matches no page warns `CONTENT_LINK_UNKNOWN_PATH`. `javascript:`, `data:` and `//host` are errors.

A site may declare **reference kinds**: one file `references/<kind>.json` in its code. A reference is written as
`` `kind:value` `` (inline code) or `[text](kind:value)` (a link). Unlike ordinary links, references are allowed in
block fields. A table with `"render": "term"` and an `href` per entry renders a link, so it is how pages link to each
other from inside blocks. The [café site][cafe] keeps its page links in `references/cafe.json` (shortened):

```json
{
  "schema": "foliwake-references/1",
  "render": "term",
  "pattern": "^[a-z][a-z0-9-]*$",
  "sets": {
    "*": {
      "menu": { "label": { "en": "Menu" }, "href": "/menu" },
      "visit": { "label": { "en": "Visit" }, "href": "/visit" }
    }
  }
}
```

```markdown
- [See the menu](cafe:menu)
- [Find us](cafe:visit)
```

- To add a page that blocks link to, add its entry to the table (the site's AGENTS.md usually says so).
- An unknown value warns `REFERENCE_UNKNOWN` with a "Did you mean". A space after the colon (`` `cafe: menu` ``)
  shows the text as code.
- A table with `"by": "<page field>"` picks its set by that page field (`country: ge`); a page without the field is
  an error.
- `"render": "image"` tables show a picture (a road sign, an icon) for `` `sign:2.4` ``.
- Tables are site code: a change reaches published pages when they are published again.

## Images and data files

- A relative path from the page file: `![A road through a forest.](./images/road.jpg)`. It must exist with exactly
  that case and stay inside the content root. Raster files only: `.jpg .jpeg .png .gif .webp .avif`.
  An SVG is shown from the media catalog: `![A stop sign.](asset:signs/stop)`.
- Describe what the picture shows. A purely decorative picture gets a space: `![ ](./images/line.jpg)`. Empty
  brackets warn `CONTENT_IMAGE_ALT_MISSING`.
- A linked picture needs a name: `[![Our roads](./images/road.jpg)](/roads)`, or text next to a decorative one.
- Limits: 20 MiB and 40 megapixels per image by default (`CONTENT_IMAGE_TOO_LARGE`, `CONTENT_IMAGE_DECODE`).
- Some sites name pictures by an art key, `![alt](art:watering/can-near-bed)`, from a folder `_art/`.
- On a site with data files (`"files"` in the site's configuration), a page may link `.geojson`, `.mp3` and, when
  allowed, `.csv`/`.json`/`.txt`, `.fwix` and `.mp4` files next to it: `[The route](./data/route.geojson)`. Problems are
  `CONTENT_DATA_*`. In blocks, data links are allowed where images are (not in heading fields). Large files go
  behind a pointer (see workflow.md).

## Repeated items and free content (planned)

> **Not available yet.** A container-blocks design is planned. Until it ships, these do not exist:
>
> - a block made of repeated groups, where each item has several fields of its own (a card with a title, a picture,
>   a price and a paragraph);
> - a block that holds free Markdown: several paragraphs per item, links, tables, numbered lists, other blocks.
>
> Do not invent syntax for them (no `::::` fences, no nested `:::`, no YAML inside blocks, no HTML comments as
> separators). What works today: one list item per thing, with bold/italic parts the block's code or CSS picks out
> (the café cards and tabs do this); several blocks in a row that the code groups (cafe-tabs); a repeated field
> (`max: null`); pictures paired with list items by order, when the block's label says so; or default content next
> to the block. If none fits, stop and say what the content needs. Details: blocks.md, "Repeated items and free
> content (planned)".

## Read and fix page check messages

Real output (long lines wrapped here):

```text
content/probe.md:12:5 error BLOCKS_INLINE_UNSUPPORTED note text: "link" is not supported in block fields yet
    (supported: text, bold, italic, code, images).
content/probe.md:20:1 error BLOCKS_CONTENT_UNEXPECTED steps items[0]: Each item must be one line of text
    (no nested lists or extra paragraphs).
7 page(s) checked: 2 error(s), 0 warning(s).
```

Each line: file, line, column, `error` or `warning`, the code, the block and field (`items[0]` is the first item,
`options[1].why` the quote under the second answer), the message and often a `fix:` line. Errors stop a page from
being previewed or published; warnings do not. `page check` exits with 1 when there are errors.

**One problem per block, often.** When a block's content does not fit its fields (a loose list, content in the wrong
order, a table), `page check` reports that first problem and stops reading the block, so a link further down in
the same block gets no message of its own yet. Fix what is reported, run `page check` again, and repeat until the
block is clean. Different blocks and pages are reported independently.

| Code | Meaning | Fix |
| --- | --- | --- |
| `CONTENT_FRONT_MATTER_MISSING` | No `---` front matter, or it is not closed | Start the file with front matter |
| `CONTENT_FRONT_MATTER_FIELD_MISSING` | `id`, `path` or `title` missing | Add it (or the mapping that gives it) |
| `CONTENT_FRONT_MATTER_FIELD_TYPE` | A number, boolean or mapping where text is expected | Quote the value |
| `CONTENT_FRONT_MATTER_FIELD_UNKNOWN` | A key like `Slug` or `sub-topic` | Use `[a-z][a-z0-9_]*`; check the spelling |
| `CONTENT_FRONT_MATTER_FIELD_SUSPECT` | A page field one letter away from a known key | Fix the spelling |
| `CONTENT_ID_INVALID` / `CONTENT_PATH_INVALID` | Wrong form | Use the suggestion in `fix:` |
| `CONTENT_ID_DUPLICATE` / `CONTENT_PATH_DUPLICATE` | Another page has it | Choose a new one |
| `CONTENT_H1_COUNT` | Not exactly one `#` heading | One `#` heading |
| `CONTENT_HEADING_SKIP` | A level skipped | Add the level in between, or change the level |
| `CONTENT_RAW_HTML` | HTML in Markdown | Write Markdown, or escape the characters |
| `CONTENT_LINK_UNKNOWN_PATH` | A root path no page has | Fix the path, or add the page |
| `CONTENT_LINK_UNNAMED` | A link with only a decorative picture | Describe the picture or add text |
| `CONTENT_IMAGE_NOT_FOUND` / `_PATH` / `_TYPE` | Wrong path, case, or file type | Fix the path; use a raster image |
| `CONTENT_IMAGE_ALT_MISSING` | `![](…)` | Describe it, or `![ ](…)` if decorative |
| `MARKDOWN_BLOCK_UNCLOSED` | A block without its closing `:::` | Add `:::` after its content |
| `MARKDOWN_BLOCK_NESTED` | `:::b` inside `:::a` | Close `:::a` first |
| `MARKDOWN_BLOCK_AS_TEXT` | `:::name` glued to text, or no `authoring` on the page | Blank lines around each marker; `authoring: blocks-v3` |
| `MARKDOWN_BLOCK_CLOSE_UNEXPECTED` | A `:::` with no open block | Remove it (often follows a nesting error) |
| `BLOCKS_UNKNOWN` | Not a block of this site | Use a name the `fix:` lists |
| `BLOCKS_VARIANT_UNKNOWN` / `BLOCKS_ARGUMENT_INVALID` | A word after the name the block does not take | See its definition |
| `BLOCKS_CONTENT_UNEXPECTED` | Content no field takes here, a missing required field, a table, a loose list | Follow the expected list in the message |
| `BLOCKS_INLINE_UNSUPPORTED` | A link in a field, an image in a heading field | Move it out of the block |
| `BLOCKS_FIELD_EMPTY` | An empty field | Write the text, or leave the optional field out |
| `BLOCKS_ITEMS_COUNT` | Too few or too many items | Respect the counts in the message |
| `BLOCKS_CORRECT_COUNT` | Wrong number of `[x]` | Follow the rule; a `multiple` variant may exist |
| `BLOCKS_OPTION_ID_*` | Answer IDs missing, duplicated, invalid or forbidden | All or none, unique, `{#a1}` form |
| `BLOCKS_PACK_MISSING` | The site code has no valid block definitions | Fix the definition error reported first |
| `CODE_COMPONENT_NOT_DECLARED` | Comes with `BLOCKS_UNKNOWN` | Fix the block name |
| `SECTION_*` | See [Sections](#sections) | |
| `TEMPLATE_UNKNOWN` / `TEMPLATE_PATH` / `TEMPLATE_BLOCK` | Template missing, wrong path, block not allowed | Check `templates/<name>/<name>.json` |
| `REFERENCE_UNKNOWN` | A value not in the table | Use the suggested value, or add the entry |
| `REFERENCE_SET_MISSING` | The page lacks the field the table's `by` names | Add it to the front matter |

The complete catalogue is §7.3 of `docs/contracts/content-components.md`.

[cafe]: https://github.com/foliwake/foliwake-cafe
[kitchen-notes]: https://github.com/foliwake/foliwake-showroom/tree/main/demos/kitchen-notes
