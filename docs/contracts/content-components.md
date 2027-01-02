# Contract: Content and Components

Status: **specification, implemented by the engine.** Examples are specifications, not test results.

Scope: what an author writes in a local Markdown file, the semantic HTML it becomes, how plain JavaScript/CSS components attach to that HTML, and what the local development server does. Release records, the live page shell and HTTP/CDN behavior belong to [releases-delivery.md](releases-delivery.md). The exact assumptions this document makes about that contract are listed in [section 11](#11-interface-to-releases-deliverymd).

HTML contract version: **1**.

Reading conventions: "MUST" and "MUST NOT" are requirements for implementers. Claims about upstream libraries cite a primary source. Anything marked *proposal/unverified* still has to be confirmed.

## 1. Pipeline and libraries

~~~text
content/**/*.md ──read UTF-8──► remark-parse + remark-frontmatter ──► mdast
  front matter (yaml node) ──► yaml.parseDocument ──► page metadata + diagnostics
  code nodes with lang "component" ──► yaml.parseDocument ──► schema check ──► component hast
  other mdast ──► remark-rehype (raw HTML not allowed) ──► hast
hast ──► rehype-sanitize (project schema, defense in depth) ──► hast-util-to-html ──► body HTML
~~~

| Library | Use | Cited behavior |
|---|---|---|
| `remark-parse` (unified) | CommonMark parsing with unist source positions | Positions are part of unist nodes: https://github.com/syntax-tree/unist#position |
| `remark-frontmatter` | Recognizes the YAML front matter block | It "doesn't parse the data inside them", produces a node with the raw `value`, and by default only recognizes matter at the start of the document: https://github.com/remarkjs/remark-frontmatter |
| `yaml` (eemeli) | Parses front matter and component data | `uniqueKeys` defaults to `true`. With `prettyErrors` (default `true`), errors carry one-indexed `linePos` `{line, col}`. Built-in schemas include `core` and `failsafe`. `maxAliasCount` defaults to 100: https://eemeli.org/yaml/ |
| `remark-rehype` | mdast → hast | `allowDangerousHtml` defaults to `false`, so raw HTML is not kept in hast: https://github.com/remarkjs/remark-rehype |
| `rehype-sanitize` / `hast-util-sanitize` | Final allowlist | GitHub-style default schema. Supports the `protocols` field and the `data*` attribute wildcard: https://github.com/rehypejs/rehype-sanitize, https://github.com/syntax-tree/hast-util-sanitize |
| `hast-util-to-html` | Serialization and escaping | https://github.com/syntax-tree/hast-util-to-html. The exact entity forms (for example `&#x3C;` or `&lt;`) are *unverified*, so tests compare parsed DOM (section 4.4) |

Schema validation is a small hand-written validator over the `yaml` Document AST. It needs AST nodes so it can report positions. No Zod, JSON Schema or general schema registry is used. GFM (tables, strikethrough, task lists), heading IDs, footnotes, directives and MDX are not supported in contract version 1. Amendment 2026-11-16: GFM pipe tables are supported in page content (§3.6), through `micromark-extension-gfm-table` + `mdast-util-gfm-table` (the table part of remark-gfm only); the rest of GFM is still not supported.

## 2. Files, front matter and page identity

### 2.1 Source files

- **Content root:** `content/` in the working directory by default (configurable). **Pages:** every `*.md` file under the content root, recursively. Directories or files whose name starts with `.` are skipped.
- **Encoding:** UTF-8. A leading BOM is removed. Invalid UTF-8 → `CONTENT_ENCODING`. A file over 1 MiB → `CONTENT_FILE_TOO_LARGE`.
- **Paths in diagnostics:** relative to the working directory, with `/` separators.
- **Positions:** `line` and `column` are 1-based. Columns count UTF-16 code units as unist reports them, and are measured on the original file. For YAML inside a fence, absolute line = fence opening line + YAML line.

### 2.2 Front matter

The file MUST start with a `---` line and a closing `---` line, with a YAML mapping between them, unless a path mapping rule of its source matched it (below): then front matter is optional and a file without it is read as one with an empty mapping, so every value comes from the rule. A key the page still needs and the rule does not give is `CONTENT_FRONT_MATTER_FIELD_MISSING` at 1:1, naming the rule.

| Key | Type | Required | Rule |
|---|---|---|---|
| `id` | string | yes² | `^[a-z0-9]+(-[a-z0-9]+)*$`, at most 64 characters. Stable for the life of the page. Independent of the filename and URL. Renaming the file keeps the ID. |
| `path` | string | yes¹ | Normalized URL path (2.3). |
| `title` | string | yes | Non-empty. Used for the document `<title>`. Not rendered in the body. |
| `description` | string | no | Non-empty if present. Used for `<meta name="description">`. |
| `lang` | string | no | A BCP 47 tag (`^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$`, e.g. `ru`, `en-GB`), otherwise `CONTENT_LANG_INVALID`. Used for `<html lang>` instead of the shell's language (local, preview and live). Recorded in the entry metadata **only when set**, so pages without it keep their entry digests. |
| `template` | string | no | The page template (§13). No value means no template. Recorded as `entry.metadata.template` only on pages that name one. |

Values are never coerced, so `id: 42` is a number and gives `CONTENT_FRONT_MATTER_FIELD_TYPE` ("quote it: `id: \"42\"`"). `authoring` (the source dialect) is the other known key.

**Page fields** (2026-11-14). Any other key is a page field when its name is a lower-case letter followed by lower-case letters, digits and `_` (`^[a-z][a-z0-9_]*$`, at most 32 characters); a key of any other shape (`Slug`, `sub-topic`) is `CONTENT_FRONT_MATTER_FIELD_UNKNOWN`, with a "Did you mean" for a known key. A page field's value is one line of text or a list of them:

- text: a YAML string, at most 500 characters (code points), no control characters; a list: at most 20 such strings (`subtopics: [plant_watering, signals]`, an empty list is kept). No value (`key:`) is the same as no key.
- Anything else is `CONTENT_FRONT_MATTER_FIELD_TYPE`: a number or boolean is not coerced ("quote it"), a mapping or a nested list is refused. (The front matter YAML has no date type: `date: 2026-11-14` is the text `"2026-11-14"`.) A value or list over its limit, or a page with more than 32 page fields, is `CONTENT_FRONT_MATTER_FIELD_LIMIT`.
- A page field whose name is one edit away from a known key (`descripton`, `templte`), or from a page field a path mapping rule of the page's source writes (`subtopcs` next to a rule's `subtopics`), is kept, with the warning `CONTENT_FRONT_MATTER_FIELD_SUSPECT` naming the key it resembles; the page still renders.
- Page fields carry no meaning for the engine and are not rendered in the body. Only the fields the code release's `site.yaml` lists in `head.fields` are named in the page's `<head>` when it is served, one `<meta name="foliwake:field:<name>" content="<text>">` per text (releases-delivery.md §7, amendment 2026-11-25); the stored body never changes for them. They are recorded as `entry.metadata.fields` (name → text or list, in front matter order) **only on pages that have some**, so other entries keep their digests, and a query index can list them as columns (releases-delivery.md, `query.yaml` properties). A known key never becomes a page field.
- **Page image** (amendment 2026-12-05). The page field `image` names the page's link preview image: one path relative
  to the page, an art key or a catalogue reference (`asset:…`), checked and described exactly like a body image (so it
  is part of `media`, the source digest and the publication), with the same diagnostics, reported at the front matter
  with `field: "image"`; a list is `CONTENT_IMAGE_PATH`. The URL of its largest variant (`src`) is recorded as
  `entry.metadata.image`, only on pages that name one or get one from `pageImage: first` (next item). It is the engine's
  own `/media/<sha256>.<ext>`, also when a CDN resizes the page's images: the CDN's URLs are in `srcset` only (§4.2).
  Beside it `entry.metadata.image_srcset` records each offered size, `{width, url}` with widths ascending, the same
  candidates that a body image has in `srcset` (since 2026-12-30). A query index gives them as `image.src` and
  `image.srcset` (releases-delivery.md §3.7). It stays a page field as well. Composition: releases-delivery.md §7,
  amendment 2026-12-05.
- **The first picture as the page image** (amendment 2026-12-30). With `pageImage: first` in `site.yaml` of the code a
  page is compiled with, a page without the page field `image` has the first eligible picture of its body as its page
  image: the first `<img>` in document order of the finished body, after all blocks and pictures are placed. A page
  field `image`, also from a path mapping, always decides alone: when it is invalid its diagnostic stays and no picture
  is chosen. `image:` with no value is no page field.
  - Eligible: a Markdown picture, also in a link, a table, a list or a quote; a picture in an image field or in the text
    of a site block; the picture of a hero, a lesson step or a question. It may be a file beside the page, an art key or
    an item of the media catalog, and a GIF. A missing description (`![](…)`) does not exclude it.
  - Not eligible: an SVG of the media catalog, which social networks do not show; a picture the author marked as
    decorative (`![ ](…)`, `alt: ""` in YAML); a picture of an inline reference or an entity (§3.7); a draft and a
    placeholder of local work; what is not in the body (a block shown as a problem box, a link to a file, section
    metadata, the site's header and footer).
  - Eligibility belongs to the place, not to the file: a file that is decorative at one place and content at a later one
    is chosen for the later one.
  - The choice adds no use, upload or input: the body, `media`, the source digest and the bindings of an entry are the
    same with and without it. Only `metadata.image` and `metadata.image_srcset` differ, and with them the entry digest.
    (The migration that turns the setting on compiles with other code, so entries that record their code have another
    `compiled_with` too.)
  - `page check`, `dev`, preview and publication choose alike. Turning the setting on or off for a site with live pages
    needs a whole-site migration (releases-delivery.md §6.12).

¹ Unless a path mapping of the page's source gives it (below).

² Unless the engine bound the page's identity (a synced source with the page ledger, content-source-plugins.md §5.2): then a file without `id` gets the bound page ID, and a written `id` must equal it.

**Values from a source path mapping** (2026-11-14). A source can carry path mappings (`sources[i].mappings`, content-source-plugins.md §5.1): rules that give each of its Markdown files a page path and front matter values from the file's source-relative path. For a file a rule matches:

- A key the file does not write (or writes without a value) takes the rule's value: `path`, `title`, `description`, `lang`, `template`, and page fields. A key the file writes wins **as a whole** (a list is replaced, never merged) and follows its own rules above. So `path`, and `title`, are not required in the file when the rule gives them; a rule without `path` leaves `path` required.
- A `path` written in the file while the rule gives one is kept, with the warning `CONTENT_PATH_OVERRIDES_MAPPING` naming the rule's path, so a path left over after a migration stays visible.
- A file an `ignore` rule matches is not a page. A file no rule matches is `SOURCE_PATH_UNMAPPED`; a value the rule captured that breaks the rules of where it goes is `SOURCE_MAPPING_VALUE_INVALID`. Both are errors at 1:1, naming the file and the rule; the file is then not checked further.
- Values from a rule are positioned at 1:1 (the rule is not in the file), so two files a rule gives one path are both `CONTENT_PATH_DUPLICATE` at 1:1.

### 2.3 Path normalization policy

The path in the file must **already** be normalized. The generator never rewrites it silently. If it is not normalized, the generator reports `CONTENT_PATH_INVALID` and puts the normalized suggestion in `fix`.

- Pattern: `^/$` or `^(/[a-z0-9]+([-_][a-z0-9]+)*)+$`, at most 200 characters: each segment is lowercase letters and digits joined by single `-` or `_` (`/lessons/plant_basics/plant-watering`). A segment never starts or ends with `-` or `_`, so it never collides with the reserved `/_dev`, `/_preview` or `/_foliwake…` routes. `_` is accepted since 2026-11-14; an older engine refuses such paths.
- No trailing slash (except `/`), no uppercase, no `.`/`..` segments, no `//`, no file extension, no query or fragment, no percent-encoding.
- Suggestion algorithm (for `fix` only): lowercase, drop query and fragment, collapse `//`, strip a trailing `/` and a `.md`/`.html` suffix, replace each run of other characters with `-` (a run of only `_` with one `_`), trim `-` and `_` at the ends of a segment.
- Reserved prefixes → `CONTENT_PATH_RESERVED`: `/media`, `/components`, `/scripts`, `/styles`, `/_dev`, `/code` (code releases, per releases-delivery.md), `/_preview` (preview route), `/editor` (authoring-tool data) and `/references` (inline reference tables, §3.7; added 2026-11-16, so a page already at such a path must move). A path equal to a reserved prefix or below one is rejected.

### 2.4 Site-level uniqueness

The generator builds an index of all pages on every validation run, including every local request. Duplicate `id` → `CONTENT_ID_DUPLICATE`. Duplicate `path` → `CONTENT_PATH_DUPLICATE`. One diagnostic is emitted **per involved file**, positioned at that file's value and naming the other files. A duplicate is an error for every involved page. No file "wins".

### 2.5 Empty and malformed files

| Input | Result |
|---|---|
| 0 bytes or whitespace only | `CONTENT_EMPTY_FILE` at 1:1 |
| No front matter, or `---` never closed (it is then parsed as a thematic break) | `CONTENT_FRONT_MATTER_MISSING` at 1:1; no front matter is allowed in a file a path mapping rule matched (§2.2), an unclosed `---` never is |
| Front matter YAML syntax error | `YAML_SYNTAX` at the parser's position |
| Front matter is not a mapping | `CONTENT_FRONT_MATTER_NOT_MAPPING` |
| Valid front matter, empty body | `CONTENT_H1_COUNT` (a page needs exactly one `#` heading) |
| Unreadable or deleted file | `CONTENT_READ_FAILED`. Never treated as "page removed" for publication purposes (see document 09, section 3) |

The fixes of these errors name only the keys the file must write itself: `id`, `path` and `title` without a rule, fewer when a rule or the engine gives them. Front matter that is not a mapping, and a YAML syntax error in it, add that it is one `key: value` per line (`description: Short description`).

## 3. Markdown and component grammar

### 3.1 Supported Markdown (CommonMark, plus GFM tables)

Supported: ATX and setext headings, paragraphs, emphasis, strong, inline code, inline and reference links, autolinks (`<https://…>`), images, ordered and unordered lists, block quotes, fenced and indented code, thematic breaks and hard line breaks. Amendment 2026-11-16: GFM pipe tables (§3.6), the one extension beyond CommonMark.

**Raw HTML** (block or inline HTML nodes in mdast) is an error, `CONTENT_RAW_HTML`. The text is not silently dropped, so authors know their markup did not appear. Character references such as `&lt;b&gt;` are ordinary text and render escaped.

### 3.2 Heading policy

- The Markdown body MUST contain exactly one level-1 heading → otherwise `CONTENT_H1_COUNT` (error). A fragment page (page field `fragment: header|footer`, §4 site chrome) has no heading rules.
- Component headings are fixed at **`<h2>`**: the hero `title`, and the optional accordion `title`. Accordion item titles are `<summary>` text, not headings. Every lesson step `title` is an `<h2>` too (§4.5).
- Headings are checked in document order, with component `<h2>`s included in the sequence. If the first heading is not `h1`, or a level is skipped (for example `h1` followed by `h3`), the result is `CONTENT_HEADING_SKIP` (warning).
- Heading `id` attributes and anchors are not generated in version 1.

### 3.3 Component fences

A component is a **top-level** fenced code block whose info string is exactly `component`. Backtick and tilde fences are both accepted. The fence content is YAML.

| Fence form | Result |
|---|---|
| `` ```component `` at the top level, opening at column 1 | Component |
| `` ```component hero `` (extra words) | `COMPONENT_FENCE_INFO` error ("put `name: hero` inside the fence") |
| `` ```Component `` / `` ```COMPONENT `` | `COMPONENT_FENCE_CASE` warning; rendered as ordinary code |
| Component fence inside a list or block quote, or indented | `COMPONENT_FENCE_NESTED` error |
| Any other info string (`yaml`, `js`, empty), or an indented code block | Ordinary code (3.5) |

An unclosed fence runs to the end of the file, as CommonMark specifies. The resulting YAML or field errors are reported as usual.

### 3.4 Component YAML rules (also apply to front matter)

- Parse with `yaml` version 1.2, `schema: 'core'`, `uniqueKeys: true`, and no `customTags` (*proposal; options are cited in section 1*).
- Duplicate keys → `YAML_DUPLICATE_KEY`, at the second occurrence.
- Aliases, anchors, explicit tags (`!!str`, `!foo`, `!!js/function`), merge keys (`<<`) and multiple documents → `YAML_UNSUPPORTED`. The validator walks the Document AST and rejects them before any value is converted to JavaScript.
- The top level MUST be a mapping (`COMPONENT_NOT_MAPPING`) with a `name` string (`COMPONENT_NAME_MISSING`) that names a known schema (`COMPONENT_NAME_UNKNOWN`).
- Field order in the source never matters. Output order is fixed by the schema.
- Values are not coerced: `title: 2024` is a number → `COMPONENT_FIELD_TYPE`. `title:` with nothing after it is `null` → `COMPONENT_FIELD_TYPE`, or `COMPONENT_FIELD_MISSING` if the field is required.
- Strings are plain text. They are not interpreted as Markdown or HTML: `**bold**` stays literal. YAML block scalars (`|`, `>`) are allowed. A required string that is empty after trimming → `COMPONENT_FIELD_EMPTY`.
- Validation collects all diagnostics, sorted by file, line and column. A wrong-typed container does not also report missing children.

### 3.5 Ordinary code

Code fences and indented code render as `<pre><code>`. A `lang` value produces `class="language-<lang>"`, following the mdast-util-to-hast convention (https://github.com/syntax-tree/mdast-util-to-hast). An author who wants to show component syntax uses a different info string, such as `yaml` or `text`.

### 3.6 Tables (GFM pipe tables, amendment 2026-11-16)

Page content (every dialect, contracts 1 and 2) may hold GitHub-flavored Markdown pipe tables: a header row, a delimiter row (`---`, with `:---` left, `:---:` center, `---:` right alignment), then body rows. Cells hold inline Markdown (emphasis, strong, inline code, links, images); `\|` writes a `|` inside a cell, inline code included. Every link and image in a cell is checked like any other (§5); raw HTML in a cell is `CONTENT_RAW_HTML`. A table may interrupt a paragraph, as on GitHub.

Before 2026-11-16 the parser was CommonMark only: a table was one paragraph whose text kept the pipes and the `---` row, with no diagnostic.

**HTML.**

```html
<div data-table>
<table>
<thead>
<tr>
<th scope="col" data-align="left">Sign</th>
<th scope="col">Meaning</th>
</tr>
</thead>
<tbody>
<tr>
<td data-align="left"><strong>Stop</strong></td>
<td><a href="/rules">rules</a></td>
</tr>
</tbody>
</table>
</div>
```

- `<div data-table>` is the container a site styles for horizontal scrolling on narrow screens (`overflow-x: auto`); it has no other attribute.
- The first row is `<thead>` with `<th scope="col">`; the other rows are `<tbody>` with `<td>`. A table with no body rows has no `<tbody>`.
- Alignment is `data-align="left|center|right"` on every cell of the column; a column without alignment has none. No `style` and no obsolete `align` attribute is emitted (the sanitizer allows neither).
- No `colspan`, `rowspan`, `<caption>` or row headers (`scope="row"`): GFM has no syntax for them.

**Checks** (all warnings; the page renders):

- `CONTENT_TABLE_RAGGED`: a row with fewer cells than the header gets empty cells; a row with more loses the extra cells (GFM behaviour). One warning per such row, at the row (fewer) or the first extra cell (more).
- `CONTENT_TABLE_EMPTY`: a table with a header and no body rows, or whose cells are all empty.
- `CONTENT_TABLE_MALFORMED`: a paragraph that starts like a table (a line with `|`, then a delimiter row) that GFM did not accept because the header and delimiter rows have different cell counts. It renders as a paragraph of text, as before.

**Blocks.** Tables inside `:::` blocks stay unsupported: `MARKDOWN_BLOCK_UNSUPPORTED` in `blocks-v1`, `BLOCKS_CONTENT_UNEXPECTED` in site blocks (`blocks-v2`, `blocks-v3`; no field type reads a table). Before 2026-11-16 a site block took a table as a `text` field paragraph with its pipes; that is now an error. Markdown fields of YAML components (the lesson `body`, §4.5) keep their own CommonMark subset: a table there stays text.

**Base styles.** create-foliwake's starter `styles/styles.css` (and the repository's `styles/styles.css`) style the shape with the colour tokens: borders, cell padding, a bold header on the surface colour, `data-align`, and the scrolling container.

### 3.7 Inline references (amendment 2026-11-16, additive to HTML contract 2)

A site may declare **reference kinds**: a plant label, a care rule, a watering state. Each kind is one file of site code, `references/<kind>.json`, with its images next to it under `references/`. No key in `site.yaml` or in the server configuration: the file declares the kind, and a site without `references/` sees no change at all.

**Authoring.** Two forms, both plain CommonMark:

| Form | Example | Result |
|---|---|---|
| inline code `` `kind:value` `` | `` `sign:2.3` `` | the entry's image (`render: image`) or label (`render: term`) |
| link `[text](kind:value)` | `[Red and amber together](law:article_29_10)` | the same, with the link text as the `alt` (image) or the text (term) |

- Only the **whole** code span counts, exactly `kind:value` without spaces, and only for a declared kind. `` `sign: 2.3` `` (a space), a code block, or an undeclared kind (`` `foo:bar` ``) stays ordinary code: that is how a page shows the literal text.
- A link whose scheme is a declared kind is a reference, not `CONTENT_URL_SCHEME`. A kind can never be an allowed link scheme (`https`, `mailto`, …).
- References are resolved after the front matter and the section metadata (§4.8), before blocks read their fields: a reference in a site block field (a heading, a `list` item, an answer) renders the same HTML as in running text. YAML component fields and `blocks-v1` blocks keep their text literal.

**Table format** (`foliwake-references/1`):

```json
{
  "schema": "foliwake-references/1",
  "render": "image",
  "pattern": "^[0-9A-Z]+(?:\\.[0-9]+)*$",
  "by": "country",
  "sets": {
    "ge": { "2.3": { "image": "sign/ge/2.3.svg", "name": { "ru": "…", "en": "…" }, "width": 700, "height": 700 } }
  }
}
```

| Key | Meaning |
|---|---|
| `render` | `image` → `<img>`; `term` → `<a>` or `<span>` |
| `pattern` | the value rule, a regular expression without flags (1–256 characters; anchor it) |
| `by` | the page field that selects the set (front matter, or a path mapping rule's `metadata`); without `by` the table has one set, `"*"` |
| `sets.<set>.<value>` | `image` kinds: `image` (a path inside `references/` with an image extension, or an `https:` URL), `name` (language → text; the `alt`), `width`, `height` (optional). `term` kinds: `label` (language → default text), `title` (language → tooltip), `href` (optional: a root path or an `https:` URL) |

Limits (checked by `page check` and when a code release is prepared; a violation refuses the release, like `BLOCKS_PACK_INVALID`): at most 10 kinds per site, 1 MiB per file, 5000 entries per set, values of at most 64 characters that match `pattern`, texts of 1–200 characters, set names `[a-z0-9_-]{1,32}`, kind names `[a-z][a-z0-9-]{0,31}`; every `image` path is a file of the release (`REFERENCES_IMAGE_MISSING`). A table without sets, or with an empty set, is valid: every use is `REFERENCE_UNKNOWN`. `$schema` (a string, for editors) is ignored. The table's signature is the sha256 of its canonical JSON.

**Which table.** Exactly as block definitions (`releases-delivery.md` §3.2): preview and publication use the tables of the code release the operation compiles with (`compilation_code_release`), never the working folder; `page check` and `dev` use the working folder; a source sync checks against the live code. A page's language for names and labels is its `lang`, else the shell language; then the primary subtag; then the first text of the entry; then the value itself.

**HTML** (attribute order fixed):

| Case | HTML |
|---|---|
| image | `<img class="ref ref-sign" data-ref="sign:2.3" src="…" alt="name or link text" title="2.3" width="700" height="700">` (`width`/`height` only when the table has them; `loading`/`decoding`/`fetchpriority` as for any image, §5.2) |
| term with `href` | `<a class="ref ref-law" data-ref="law:article_1" href="/law#a1" title="…">text</a>`; inside another link it is the `<span>` form |
| term without `href` | `<span class="ref ref-law" data-ref="law:article_29_10" title="…">text</span>` (text: the link text, else `label`, else the value; no `title` without one) |
| unknown value | `<code class="ref-unknown" data-ref="sign:2.33">sign:2.33</code>`; the link form keeps its text: `<span class="ref-unknown" data-ref="law:x">text</span>` |
| value not matching `pattern` | ordinary `<code>` (the link form: `<span class="ref-unknown">text</span>`) |

`data-ref` carries `kind:value` exactly as written: one attribute for site CSS, blocks and hosts (`[data-ref^="sign:"]`). `src` is `/references/<path>` locally (served by `dev` from the working folder) and `/media/<sha256>.<ext>` in preview and publication — the media bus, never `/code/…` (`releases-delivery.md` §7). Images given as `https:` URLs are used as written.

**Record.** A page that used a table carries `references` in its page result: the signature of each table it used and the release paths of the images it shows; its content entry records `metadata.references` (kind → signature) and `compiled_with`, and lists the image keys in `media` (`releases-delivery.md` §3.2). A page without references carries nothing new. A code release that changes or removes a table live pages were compiled with warns (`REFERENCES_TABLE_CHANGED` / `REFERENCES_TABLE_REMOVED`) and goes live; republishing compiles the pages with the new table.

**Collections (amendment 2026-12-20, [structured-content.md](structured-content.md) §6.0).** On a site with the setting `collections`, a reference may also name a collection of the compiling code: `` `events:qld-1859` `` renders the entity's `display` with the HTML above (`ref ref-<collection>`, `data-ref`, `title`, an `<a>` when the display has an `href`), and the page binds the collection version it was rendered from (`metadata.entities`). An unknown key is the error `ENTITY_UNKNOWN`, not the warning `REFERENCE_UNKNOWN`, and its message suggests no other key. A name may not be both a kind and a collection.

## 4. Component schemas and expected HTML

### 4.1 Common HTML rules

- Component root: `<div data-component="<name>" class="<name>">` (HTML contract 2; contract 1 releases have `<section data-component="<name>" class="<name>">` and are served as recorded). A site block with `details` has `<details data-component="<name>" class="<name>">` (§4.7). Select by attribute, never by tag. `data-component` is the identity used by the loader and scripts. `class` is a styling convenience with the same value. Names match `^[a-z][a-z0-9-]*$`.
- Every named field is an element with `data-field="<field>"`. It is a **direct child of its owner**: the component root, or the repeated item.
- A list field renders as `<div data-field="<list>">`. Its direct children are the repeated items, each marked with the boolean attribute `data-item`. Item fields are direct children of their item.
- Scripts therefore select a field with `owner.querySelector(':scope > [data-field="x"]')`. That selector cannot match a same-named field in a nested item.
- A mapping field rendered as its own element (the lesson `question`, §4.5) owns its sub-fields. The question's sub-fields sit in its single `<fieldset>`, which HTML requires for a `<legend>`; that is the one documented extra level.
- An optional field that is absent emits **no element**. Empty placeholder elements are never generated.
- The body contains no `<script>`, `<link>`, `<style>`, `id`, inline `style` or event attribute, and no code-release URL.

### 4.2 Hero

| Field | Type | Required | HTML |
|---|---|---|---|
| `title` | non-empty string | yes | `<h2 data-field="title">` |
| `description` | non-empty string | no | `<p data-field="description">` |
| `image` | mapping `{src, alt}` | no | `<img data-field="image" src srcset sizes width height alt>` |
| `image.src` | local image path (section 5) | yes, if `image` is present | `src` = largest variant URL; `srcset`, `width`, `height` from the media provider (5.2) |
| `image.alt` | string (may be `""`) | yes, if `image` is present | `alt`. `alt: ""` explicitly marks the image as decorative |

The title comes first, then the description and image. CSS controls visual placement. A hero follows the same
loading rules as any other content picture.

**Image attributes.** In a hero or Markdown, the following attributes precede any loading hints in this order.

~~~html
<img data-field="image" src="<largest variant>" srcset="<url> <w>w, …" sizes="(max-width: 68rem) 100vw, 68rem" width="<W>" height="<H>" alt="…">
~~~

Only the hero in this example has `data-field`. The candidate widths are 480, 960 and 1600 px below the oriented
width, plus that width itself. A GIF has only its own width. An SVG of the media catalog is one file for every size: it
has neither `srcset` nor `sizes` (media-catalog.md §8.3). The engine never upscales. The `width` and `height`
attributes give the dimensions after EXIF orientation.

In engine previews and publications, `src` is always the full-width re-encode. Starting there, consider smaller
encodes in descending width order. Omit a size if the last size kept takes no more bytes and is at most twice as
wide. Otherwise keep it. This applies to every format and to both page files
and Media originals. Only retained files enter `srcset` (ascending width), the page's media list and the upload
list. The encoder cache can keep every width. Local development still offers all candidate widths on demand.

The following example shows the local 960 × 400 hero in F01 before loading hints.

~~~html
<img data-field="image" src="/media/images/road.jpg?w=960" srcset="/media/images/road.jpg?w=480 480w, /media/images/road.jpg?w=960 960w" sizes="(max-width: 68rem) 100vw, 68rem" width="960" height="400" alt="A road through the countryside">
~~~

The page's `media` list contains both sizes. Each item records `source` (`images/road.jpg`), the corresponding
`url` from `srcset` and its numeric `width`. The separate `images` list contains sorted local source paths, here
`["images/road.jpg"]`. Even for pages excluded by `renderPages`, the engine collects these paths without reading
image files. See also the 960 × 400 example in §4.4.

_Image resizing by a CDN._ With `media.resize` set to `cdn` and a configured `cdnBase`, a publication stores
only the full-width re-encode, with the same validation and metadata stripping. The entry records the origin in
`metadata.image_cdn`. The file is the `src` and the only media key for that image. The stored `srcset` lists
all candidate widths as Cloudflare Images transforms, without comparing sizes, in this form
`<cdnBase>/cdn-cgi/image/width=<w>,format=auto,quality=80,metadata=none/media/<sha256>.<ext> <w>w`.
Preview and live share the stored body. The preview listener maps these candidates to `/media/<sha256>.<ext>`
because the media host serves only live images (releases-delivery.md §3.4.4).

_Native lazy loading._ With the default `media.loading: lazy`, all images in the first root
`<section data-section>` stay eager. Without sections the first image stays eager. For each body, find the first
eligible picture (§2.2) in reading order at least 480 px wide and 180 px tall after orientation. Search only the
first two sections, or the whole body without sections. Skip decorative placements, stand-ins and inline
references. Only this picture gets `fetchpriority="high"` and it too loads eagerly. If none qualifies, omit the hint.
All remaining images outside the eager group get `loading="lazy" decoding="async"`. These fixed attributes follow
the image attributes above. With `media.loading: eager` omit all three hints. The same body supplies the full page
and `.plain.html` in preview and live. These rules apply when a page is prepared, independently for each fragment.
When composing a full page, remove `fetchpriority="high"` from header and footer images. Only a picture in
`<main>` can keep the hint. If the main body has none, the full page has none. Leave loading and decoding
unchanged, including for fragments prepared by older versions.

### 4.3 Accordion

| Field | Type | Required | HTML |
|---|---|---|---|
| `title` | non-empty string | no | `<h2 data-field="title">` before the items |
| `items` | list, at least 1 entry (`COMPONENT_LIST_EMPTY`) | yes | `<div data-field="items">` |
| `items[n]` | mapping | — | `<details data-item>` |
| `items[n].title` | non-empty string | yes | `<summary data-field="title">` |
| `items[n].answer` | non-empty string | yes | `<p data-field="answer">` |

The answer is a single plain-text paragraph. Rich answers are deferred. The generator does not add a `name` attribute to `details` (no exclusive-open behavior), `open` attributes or IDs.

### 4.4 Complete expected output for the two candidate pages

`content/index.md` (F01):

~~~~markdown
---
id: home
path: /
title: Welcome
---

# Welcome

This is an ordinary paragraph with [a link](/questions).

```component
name: hero
title: Learn at your own pace
description: Short lessons and clear explanations.
image:
  src: ./images/road.jpg
  alt: A road through the countryside
```
~~~~

Body HTML (local media mapping):

~~~html
<h1>Welcome</h1>
<p>This is an ordinary paragraph with <a href="/questions">a link</a>.</p>
<div data-component="hero" class="hero">
  <h2 data-field="title">Learn at your own pace</h2>
  <p data-field="description">Short lessons and clear explanations.</p>
  <img data-field="image" src="/media/images/road.jpg?w=960" srcset="/media/images/road.jpg?w=480 480w, /media/images/road.jpg?w=960 960w" sizes="(max-width: 68rem) 100vw, 68rem" width="960" height="400" alt="A road through the countryside">
</div>
~~~

Page metadata (the content generation result; the body is shown as `…`):

~~~json
{
  "htmlContract": 1,
  "id": "home",
  "path": "/",
  "title": "Welcome",
  "description": null,
  "lang": null,
  "source": "index.md",
  "components": ["hero"],
  "media": [
    { "source": "images/road.jpg", "url": "/media/images/road.jpg?w=480", "width": 480 },
    { "source": "images/road.jpg", "url": "/media/images/road.jpg?w=960", "width": 960 }
  ],
  "images": ["images/road.jpg"],
  "body": "…",
  "diagnostics": []
}
~~~

`components` lists distinct names in order of first appearance. `source` and `media[].source` are relative to the content root. `media[].url` is whatever the injected media mapping returned (section 5.2).

`content/questions.md` (F02):

~~~~markdown
---
id: questions
path: /questions
title: Questions
---

# Questions

```component
name: accordion
items:
  - title: Can I study offline?
    answer: The first version runs locally on your computer.
  - title: When are my edits published?
    answer: Only when you explicitly publish the page.
```
~~~~

~~~html
<h1>Questions</h1>
<div data-component="accordion" class="accordion">
  <div data-field="items">
    <details data-item>
      <summary data-field="title">Can I study offline?</summary>
      <p data-field="answer">The first version runs locally on your computer.</p>
    </details>
    <details data-item>
      <summary data-field="title">When are my edits published?</summary>
      <p data-field="answer">Only when you explicitly publish the page.</p>
    </details>
  </div>
</div>
~~~

**Comparison rule:** expected HTML is compared as parsed DOM. Whitespace-only text nodes between elements are ignored, and attribute order and quoting style are not significant. Byte-exact output is still required to be **deterministic** for identical input and mapping, because the content hash depends on it. Invariant: running the sanitizer over generator output changes nothing. A difference means a generator bug.

### 4.5 Lesson (still HTML contract version 1)

One lesson per component: ordered steps with explanation, an optional raster image and an optional single-answer question. Source identifiers are preserved, not normalized.

| Field | Type | Required | HTML |
|---|---|---|---|
| `lessonId` | source ID | yes | `data-lesson-id` on the root |
| `steps` | list, at least 1 entry (`COMPONENT_LIST_EMPTY`) | yes | `<ol data-field="steps">` |
| `steps[n]` | mapping | — | `<li data-item data-step-id="<id>">` |
| `steps[n].id` | source ID, unique in the lesson | yes | `data-step-id` |
| `steps[n].title` | non-empty string | yes | `<h2 data-field="title">` |
| `steps[n].body` | non-empty Markdown string (subset below) | yes | `<div data-field="body">` with the rendered blocks |
| `steps[n].image` | mapping `{src, alt}`, as the hero image | no | `<img data-field="image" …>` (§4.2 image form) |
| `steps[n].question` | mapping | no | `<form data-field="question" data-question-id data-correct method="dialog">` |
| `question.id` | source ID, unique in the lesson | yes | `data-question-id` |
| `question.prompt` | non-empty string | yes | `<legend data-field="prompt">` |
| `question.setup` | non-empty string | no | `<p data-field="setup">` |
| `question.options` | list, at least 2 entries (`COMPONENT_LIST_TOO_SHORT`) | yes | `<div data-field="options">` |
| `options[n]` | mapping | — | `<label data-item data-option-id="<id>">` with `<input type="radio" name="answer" value="<id>">` and `<span data-field="text">` |
| `options[n].id` | source ID, unique in the question | yes | `data-option-id`, radio `value` |
| `options[n].text` | non-empty string | yes | `<span data-field="text">` |
| `options[n].feedback` | non-empty string | no | `<dt data-option-id>`/`<dd>` pair in the explanation |
| `question.correct` | the ID of one of the question's options (`COMPONENT_REFERENCE_UNKNOWN` otherwise) | yes | `data-correct`, and the "Верный ответ" line |
| `question.feedback` | non-empty string | yes | `<p data-field="feedback">` in the explanation |

**Source IDs** match `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$` (`COMPONENT_ID_INVALID`), so source IDs such as `T-readiness` or `regulation_hierarchy` are kept exactly. Duplicates → `COMPONENT_ID_DUPLICATE` at the second occurrence: step IDs and question IDs within the lesson, option IDs within their question. A question ID may equal its step ID (a source "choice" step is one step that is its own question). The page front-matter `id` still follows §2.2; when the source lesson ID does not fit it, the page ID differs and `lessonId` keeps the source ID.

**Feedback rule.** `question.feedback` is the shared explanation, shown after every check. An option `feedback` is shown before it when that option was chosen. A source per-option explanation that is empty is omitted (no `feedback` key), so only the shared feedback appears for that option.

**Body Markdown subset** (`body` only; every other lesson string is plain text, like hero and accordion strings): paragraphs, `*emphasis*`, `**strong**`, bullet and numbered lists, inline links (§5.1 rules: `CONTENT_URL_SCHEME`, `CONTENT_LINK_NESTED`; path-absolute targets take part in `CONTENT_LINK_UNKNOWN_PATH`) and hard line breaks (a trailing `\`). Raw HTML → `CONTENT_RAW_HTML`. Headings, images, code, block quotes, thematic breaks, reference definitions and reference-style links → `COMPONENT_MARKDOWN_UNSUPPORTED`. Positions are exact inside a literal block scalar (`body: |`, the recommended form, also with an explicit indentation indicator such as `|2` or `|-2`, where the content indentation is the key's column plus the indicator) and the value start otherwise. A step picture goes in `image`, never in `body`.

**Generated text.** For readers without JavaScript the generator adds two fixed strings to each question: the `<summary>` "Ответ и пояснения" and the prefix "Верный ответ: ". They are Russian only for now.

Expected HTML (the fixture `test/fixtures/content/lesson/content/lesson.md`, 960×400 image; whitespace between elements not significant):

~~~html
<div data-component="lesson" class="lesson" data-lesson-id="demo-lesson">
  <ol data-field="steps">
    <li data-item data-step-id="S-intro">
      <h2 data-field="title">First step</h2>
      <div data-field="body">
        <p>Text with <em>emphasis</em>, <strong>strong</strong> and <a href="/other">a link</a>.</p>
        <ul><li>one</li><li>two</li></ul>
        <p><strong>Lead</strong><br>
Next line.</p>
      </div>
      <img data-field="image" src="/media/images/road.jpg?w=960" srcset="/media/images/road.jpg?w=480 480w, /media/images/road.jpg?w=960 960w" sizes="(max-width: 68rem) 100vw, 68rem" width="960" height="400" alt="A road">
    </li>
    <li data-item data-step-id="S-check">
      <h2 data-field="title">Second step</h2>
      <div data-field="body"><p>Read the question.</p></div>
      <form data-field="question" data-question-id="q-check" data-correct="b" method="dialog">
        <fieldset>
          <legend data-field="prompt">Which one?</legend>
          <p data-field="setup">The situation.</p>
          <div data-field="options">
            <label data-item data-option-id="a"><input type="radio" name="answer" value="a"> <span data-field="text">Wrong answer</span></label>
            <label data-item data-option-id="b"><input type="radio" name="answer" value="b"> <span data-field="text">Right answer</span></label>
          </div>
        </fieldset>
        <details data-field="explanation">
          <summary>Ответ и пояснения</summary>
          <p data-field="answer">Верный ответ: <strong>Right answer</strong></p>
          <p data-field="feedback">Shared explanation.</p>
          <dl data-field="option-feedback">
            <dt data-option-id="a">Wrong answer</dt>
            <dd>Why it is wrong.</dd>
          </dl>
        </details>
      </form>
    </li>
  </ol>
</div>
~~~

Absent optional fields emit nothing: no `setup` paragraph, no `option-feedback` list when no option has feedback, no `img`. The output order is fixed by the table above.

**Why a form with `method="dialog"`.** Each question is its own `<form>`, so its radios form one group per question even when two instances of the same lesson (same IDs, same `name="answer"`) are on one page. Outside a `<dialog>`, submitting a `dialog`-method form does nothing, so a reader without JavaScript who presses Enter on a radio stays on the page. There is no submit button in the generated HTML; the player adds its own controls.

**This is learning material, not a secure exam:** the correct answer and every explanation are in the delivered HTML.

**HTML-contract decision.** The lesson is additive: hero and accordion HTML is unchanged, so the HTML contract stays **1**. Version 1 alone does not tell whether a code release can render a lesson, so a live publish also checks that the live code release declares every component a published entry uses, and preview serving checks the code it pairs with the preview content (§11 item 5).

### 4.6 Question, fence form (2026-10-25 amendment, still HTML contract version 1)

The built-in `question` component, previously reachable only as the `:::question` Markdown block, also has a **fence form** with stable answer identities and single or multiple correct answers. It is what the Google Docs connector produces from a two-column `component | question` table (written by the Google Docs sidebar prototype), and it can be written by hand.

`question` is **not a catalogue component**: it is not in `COMPONENT_SCHEMAS`, so no frontend has to declare it. A page that uses it (fence or block) lists `question` in its components, and "used ⇒ declared" applies as for the block: `page check` reports `CODE_COMPONENT_NOT_DECLARED`, and preview, publish and code promotion refuse a code release that does not declare it (§11 item 5).

````markdown
```component
name: question
id: q-3f9a1c2e7b
version: "1"
select: multiple
prompt: Какие части растения нужно поливать?
options:
  a1: Лист
  a3: Стебель
  a2: Корень
correct: a2, a3
explanation: Корень и стебель.
```
````

| Field | Type | Required | HTML |
|---|---|---|---|
| `id` | source ID (§4.5 pattern), **unique on its page** | yes | `data-question-id` on the root |
| `version` | the string `"1"`; any other string → `COMPONENT_VERSION_UNSUPPORTED`; an unquoted number → `COMPONENT_FIELD_TYPE` | yes | `data-version` on the root |
| `select` | `single` or `multiple` (`COMPONENT_FIELD_VALUE` otherwise) | yes | `data-select` on the root; radios or checkboxes |
| `prompt` | non-empty string | yes | `<legend data-field="prompt">` |
| `options` | ordered mapping **option ID → non-empty answer text**, at least 2 entries (`COMPONENT_LIST_TOO_SHORT` / `COMPONENT_LIST_EMPTY`) | yes | `<div data-field="options">` |
| `options.<id>` | answer text; the key is the **stable option ID** | — | `<label data-item data-option-id="<id>">` with `<input type="radio\|checkbox" name="answer" value="<id>">` and `<span data-field="text">` |
| `correct` | option IDs separated by commas and/or spaces | yes | `data-correct` on the form (IDs separated by one space), and the answer line |
| `explanation` | non-empty string | yes | `<p data-field="feedback">` in the explanation `<details>` |

**Stable option ID rule.** An option ID matches `^[A-Za-z][A-Za-z0-9_-]{0,63}$` (`COMPONENT_ID_INVALID`): a source ID that starts with a letter, because the Google Docs connector reads a field-path segment that starts with a digit as a list position (`options.1`). Option IDs are unique in their question by construction (a repeated key is `YAML_DUPLICATE_KEY`; a repeated table row is a connector error). The sidebar issues `a1`, `a2`, … and never reissues a removed ID during an edit. **Correctness is bound to IDs**: the mapping order is only the display order, and translated text never changes which answer is correct.

**Checks across fields.** Every ID in `correct` names an option (`COMPONENT_REFERENCE_UNKNOWN`), none twice (`COMPONENT_ID_DUPLICATE`), `correct` names at least one ID — an empty value or separators only (`","`, `", ,"`) → `COMPONENT_FIELD_EMPTY`, and `select: single` has exactly one (`COMPONENT_QUESTION_CORRECT_MULTIPLE`); `multiple` needs at least one. Two fence questions on one page with the same `id` → `COMPONENT_ID_DUPLICATE` at the second `id`, naming the line and column of the first. The same IDs on different pages (a translated tab is its own page) are intended. All diagnostics are positioned at their YAML line, which the Google Docs connector maps back to the table row.

Expected HTML (whitespace between elements not significant):

~~~html
<div data-component="question" class="question" data-question-id="q-3f9a1c2e7b" data-select="multiple" data-version="1">
  <form data-field="question" data-correct="a2 a3" method="dialog">
    <fieldset>
      <legend data-field="prompt">Какие части растения нужно поливать?</legend>
      <div data-field="options">
        <label data-item data-option-id="a1"><input type="checkbox" name="answer" value="a1"> <span data-field="text">Лист</span></label>
        <label data-item data-option-id="a3"><input type="checkbox" name="answer" value="a3"> <span data-field="text">Стебель</span></label>
        <label data-item data-option-id="a2"><input type="checkbox" name="answer" value="a2"> <span data-field="text">Корень</span></label>
      </div>
    </fieldset>
    <details data-field="explanation">
      <summary>Ответ и пояснения</summary>
      <p data-field="answer">Верные ответы: <strong>Корень</strong>, <strong>Стебель</strong></p>
      <p data-field="feedback">Корень и стебель.</p>
    </details>
  </form>
</div>
~~~

`select: single` emits `type="radio"` and the singular answer line ("Верный ответ: "). The structure is the `:::question` card's, with real option IDs instead of positions; the YAML `explanation` fills the same `<p data-field="feedback">` that the block's `> …` explanation fills.

**Generated text** (`summary`, answer-line prefix) comes from the page language as for the block: `ru`, `en` and — new — `ka`; any other language is `COMPONENT_QUESTION_LANGUAGE`. The three Georgian strings (`პასუხი და განმარტება`, `სწორი პასუხი: `, `სწორი პასუხები: `) were written without a native speaker and are **pending native-speaker review** (see `QUESTION_TEXT` in `src/content/render.ts`). Because the table is shared, a `:::question` block on a `ka` page now renders too (it was `COMPONENT_QUESTION_LANGUAGE` before).

**Answers are inspectable by design.** As with the lesson (§4.5) and the block, the correct IDs and the explanation are in the delivered HTML. This component is for learning exercises; hiding the attributes would not secure anything, and secure exam scoring (server-side answers, attempts, identity) is outside this component.

**Safety.** Every authored value is a text node or an attribute value built from validated values; raw HTML in any field is plain text and is escaped (`<script>` arrives as `&#x3C;script>`). The sanitizer allow-list grows only additively (§6), and the generator/sanitizer equality assert stays. No code runs at content time.

**HTML-contract decision: the contract stays 1.** Reasons, each backed by a test:

1. Every previously generated page is unchanged byte for byte: hero, accordion, lesson, the `:::question` block, Markdown, links, images and their diagnostics, for all content fixtures and the repository content, against a golden recorded from e7cd995 (`test/compat/html-golden.test.js`, `test/fixtures/compat-e7cd995-html/golden.json`).
2. The sanitizer allow-list is a strict superset of e7cd995's: three new section attributes (`data-question-id` source ID, `data-select` single/multiple, `data-version` 1), `input type` gains `checkbox`, and `form data-correct` widens from one source ID to one or more source IDs separated by single spaces (the old pattern is its first alternative). Nothing else changed (`test/compat/html-golden.test.js`).
3. The new markup follows every §4.1 rule: root `[data-component][class]`, fields as `data-field` direct children of their owner, items with `data-item`, no `id`, `style`, script or event attribute.
4. A frontend that only knows contract 1 keeps working: the loader finds `data-component="question"` as before, and the unchanged `components/question/question.js` of e7cd995 enhances a single-answer fence question fully (check, retry, correct and wrong feedback). For a multiple-answer question it throws before touching the DOM (no single correct option), so the loader marks the root `error` and the complete no-JavaScript question — every checkbox, the answer line and the explanation — stays visible and usable (`test/browser/question-fence.test.js`). Rendering multiple answers interactively is a feature of the frontend's `question.js`, as rendering a lesson was in §4.5; the version number of the HTML contract does not promise it.
5. Code/content pairing is unchanged: "used ⇒ declared" by name, as for the lesson and the block.

A change that altered existing markup, or that an old `question.js` could not survive safely, would bump the contract instead.

### 4.7 Site blocks (`authoring: blocks-v2`)

A site defines its own blocks as data, `components/<name>/<name>.json` (fields in order, each with a type, `min`/`max`; an `argument` or `variants` after the block name). A page with `authoring: blocks-v2` uses them as `:::name [word]` … `:::` (marker lines at column 1). The engine owns the field types: what Markdown each reads, the neutral HTML it renders and its checks; the site owns the blocks and their CSS/JS. Content is bound to fields in order, by the token class of each child (the definition is proven unambiguous when the code release is built).

| Field type | Markdown it reads | HTML |
|---|---|---|
| `heading` (`level` 2–4) | `##`/`###`/`####` heading (an anchor `{#id}` gives it an `id`) | `<h3 [id] data-field="name">` |
| `text` | a paragraph | `<p data-field="name">` |
| `list` | a bullet list (no task markers) | `<ul data-field="name"><li data-item>` |
| `choices` | a task list `- [ ]` / `- [x] … {#a1}` | `<ul data-field="name" data-select="single\|multiple"><li data-item data-option-id data-correct="true\|false">` |
| `quote` | a block quote of paragraphs | `<blockquote data-field="name"><p>…` |
| `image` | a paragraph that is exactly one image `![alt](path "caption")` | `<figure data-field="name"><img src srcset sizes width height alt><figcaption>caption</figcaption></figure>` |

- A field that may repeat (`max` ≠ 1) is wrapped once in `<div data-field="name">`, its occurrences without `data-field`.
- **Field kinds (2026-12-21; decoding only, no definition can use them yet).** A field whose kind its tag does not
  tell will carry `data-field-kind`; the six types above carry no marker and are unchanged. The engine's table of
  kinds (`src/content/field-kinds.ts`) names each kind and the element that carries it. On `blocks-v2` and
  `blocks-v3` pages the sanitizer allows exactly those pairs and `data-item` on the items, so the HTML below passes
  it unchanged; on any other page, also one with references or data links, the markers are refused:

  - `items`: `<div data-field="tabs" data-field-kind="items">`, its direct children `<div data-item>`, one per item,
    in order. The item's fields are direct children of the item, each with `data-field`. A `list` field inside an
    item keeps its own `<li data-item>`, one level deeper.
  - `content`: `<div data-field="body" data-field-kind="content">` holding the HTML the page body would produce for
    the same Markdown.
  - `link`: `<p data-field="source" data-field-kind="link"><a href>…</a></p>`. A repeated `link` field is wrapped as
    any repeated field: the wrapper `<div data-field="source">` names it, its occurrences `<p data-field-kind="link">`
    do not.

  The block kit reads them since `@foliwake/block-kit` 0.19.0, which adds `fieldKinds` (the kinds it knows), and
  the engine's `site-kit/` copy is that release: `readFields` decodes `items` to one object
  per direct `[data-item]` child (read as the root's fields are), `content` to its text (each child's collapsed text
  on its own line, a list one line per item, images nothing), `link` to `{href, text}` (a repeated one to an array of
  them). `ctx.field(name, item)` looks among an item's direct children. A kind the kit does not know is the block's
  `error` event (`BLOCK_FIELD_KIND_UNKNOWN`), never a guess. The pack still refuses the types `items`, `content` and
  `link` (`Unknown field type`): each kind becomes usable in its own later change, with its binder, its rendering
  and a build gate that refuses it for a kit without that kind (and for scripts that import the frozen
  `block-kit-1.js`). No page renders these kinds today, so no page, signature or code release changes.
- Inline content of fields: text, bold, italic, inline code; links are not supported yet.
- **`details`, a block that the reader opens (2027-01-01).** An optional key of a definition: `"details": "title"`.
  It names the first field of the block, a `heading` that occurs exactly once (no `min`, no `max`); anything else is
  `BLOCKS_PACK_INVALID`. The root element of the block is then a native `<details>`, closed, and that field is its
  `<summary>`. It opens without JavaScript and without a request.

  ```html
  <details data-component="answer" class="answer">
  <summary data-field="title"><h3 [id]>Show the answer</h3></summary>
  <div data-field="text">
  <p>More light.</p>
  </div>
  </details>
  ```

  The fields stay direct children of the root, so the block kit reads them as in any block, with the same values.
  `data-field` of the first one is on the `<summary>`, and the heading inside has the anchor: `ctx.field('title')`
  gives the `<summary>`. What a script adds to the root is inside the disclosure and hidden while it is closed. The key
  is in the signature only when set. Deploy order as for `label`: an older engine refuses the key.
- **Images inside text (2026-11-23).** A `text` paragraph, a `list` item, a `choices` answer, an answer's quote (`itemQuote`) and a `quote` paragraph may hold images among their text: `Лейка ![sign:2.1](images/2.1.png) — главная в саду.` Each goes through the same checks and variants as a body image (§5; missing alt is `CONTENT_IMAGE_ALT_MISSING`), is part of the page's media, and renders as the body's `<img src srcset sizes width height alt>` in place, inside the field's element (`<p data-field="caption">Лейка <img …> — главная в саду.</p>`); diagnostics name the field (`caption`, `options[0].why`). Still refused: an image in a `heading` field (`BLOCKS_INLINE_UNSUPPORTED`: a heading is the block's title and outline entry) and a reference-style image (`![a][ref]`). A paragraph that is exactly one image stays the `image` token, so it binds to an `image` field, never to a `text` field (the binding stays unambiguous). Pages that compiled before are unchanged: such paragraphs were errors. For block code: `fields` reads text (`textContent`), so an image inside text is not in `fields.caption`; read the element (`ctx.field('caption')`) to use it.
- `image` fields go through the same checks and variants as body images (§5: path, type, size, decoding; missing alt is the warning `CONTENT_IMAGE_ALT_MISSING`, rendered `alt=""`); their variants are part of the page's media and are published with it. The caption is the Markdown image title, rendered as plain text (no Markdown, no HTML); without a title there is no `<figcaption>`.
- **Heading anchors (blocks-v2 pages only).** A heading whose content ends, in the source, with a space or tab and `{#id}` gets `id="id"` and loses the suffix; this applies to every heading of the page (ATX, also with closing `#`s, and Setext), including heading fields inside blocks. A suffix glued to emphasis or code (`**Title**{#id}`), inside emphasis or inline code, or written with character references or escapes (`&#123;#id}`, `{\\#id}`) stays text. The ID grammar is the answer-ID grammar (a letter, then up to 63 letters, digits, `_`, `-`). `\{#id}` (escaped) and a suffix inside inline code stay text. Errors: `CONTENT_HEADING_ID_INVALID`, `CONTENT_HEADING_ID_DUPLICATE` (one namespace per page; answer IDs are separate, per question), `CONTENT_HEADING_EMPTY` (only an ID). Pages without `authoring: blocks-v2` keep `{#…}` as text.
- Block definitions travel with the code release (`blocks.json`, releases-delivery.md §3.2); pages record the definitions they were compiled with.
- **Field `label`.** Every field type, and the `argument`, may have `"label": {"ru": "Вопрос", "en": "Question"}`, the same shape as a block's label: language to non-empty text. It is for editors and travels in `blocks.json`. It is not part of the definition's signature, so adding labels changes no page, entry or "changes the definition" notice. It does change `blocks.json`, and so the code release ID. **Deploy order: engine first, then the site code.** An older engine refuses a definition with `label` or `itemQuote` (`Unknown key`): it will not build such a code release, and it reads a stored one as invalid, so an engine rollback needs the code release rolled back first.
- **`itemQuote`, a block quote under an answer.** An optional key of `choices` fields: `"itemQuote": "why"`. The value has the grammar of a field name and may not be the name of a field of the block. An answer may then have a quote directly under it, with no blank line:

  ```markdown
  - [ ] Дальше только сухая земля {#a1}
    > Влага здесь будет.
  - [x] Влага с обеих сторон {#a2}
  ```

  ```html
  <li data-item data-option-id="a1" data-correct="false">Дальше только сухая земля<blockquote data-field="why">
  <p>Влага здесь будет.</p>
  </blockquote></li>
  <li data-item data-option-id="a2" data-correct="true">Влага с обеих сторон</li>
  ```

  The quote is optional on each answer, holds paragraphs only and has the inline rules of any field; errors name the answer, e.g. `options[0].why`. Without the key, a quote under an answer stays `BLOCKS_CONTENT_UNEXPECTED`. The key is in the signature only when set. The HTML contract does not change: the same bytes come out on contract 1 and 2 (only the block root differs, §4.8), and a page's HTML changes only when it uses a quote.

  **For consumers (the site's block code, the Next reader).** The quote is a child of the `<li>`, placed right after the answer's text with no space between. So the answer's text is the `<li>`'s content without the quote; `li.textContent` includes the quote, so it is no longer the answer's text. A consumer that knows nothing of the key shows the quote inside the answer before it is answered, so consumers update before content uses it. No other field of the block can have the quote's name, so `[data-field="why"]` finds only quotes under answers.

- **Any sign in an argument (2027-01-02).** Whatever word the `pattern` of an `argument` takes is carried to `data-argument` as it was written, escaped as attribute text, also with a quotation mark, a backtick, an angle bracket or more than 128 characters. Before, such a word stopped the whole build. A word that the pattern does not take is `BLOCKS_ARGUMENT_INVALID` on its page, as it was.
- **Closed blocks (2027-01-01).** A last word that begins with `{access` is not the word of the block but its mark ([reader-access.md](reader-access.md) §2), on every site. Before, it could be the argument of a block that takes one.
- **`$schema` (2026-11-10).** A definition file `components/<name>/<name>.json` may have a top-level `"$schema"` string naming the JSON Schema for editors (`site-kit/block-1.schema.json`, generated from the validator's tables in `src/content/pack.ts` by `src/blocks/schema.ts`; a test keeps them equal). The engine removes it when it reads the folder, before the pack is assembled, so it is in no signature, no `blocks.json` and no code release ID beyond the file's own bytes. A non-string value stays `Unknown key`. Deploy order as for `label`: an older engine refuses the key.
- **block-kit (2026-11-10; replaced 2026-11-12).** The engine ships `site-kit/block-kit.js`, the module `foliwake` of block JavaScript (`defineBlock(name, (fields, ctx) => …)`, `html` of the vendored lit-html; website/guide/write-a-block.md). A block imports it by the bare specifier `foliwake`, which every composed page maps to `<codeBase>_foliwake/block-kit.js` with an import map (releases-delivery.md §3.2); `fields` reads exactly the HTML of this section. `site-kit/block-kit-1.js` (relative import `../../_foliwake/block-kit-1.js`) stays, unchanged, for sites that still import it until they migrate (served by `foliwake dev`, added to a release whose scripts name it); the new kit is not offered under the old name.
- **`ui`, `events`, `index` (2026-11-12).** A definition may have `ui` (UI language → key → non-empty text: the block's labels for its JavaScript), `events` (event type → `{"detail": {property: type}}`, types `string`, `number`, `boolean`, `string[]`, `number[]`, `boolean[]`, `object`, `unknown`; not `ready` or `error`, nor the properties `key` and `block`) and `index` (field names a build extension may index). None of them enters the signature, so equal signatures still render equal HTML. The generated descriptor carries `ui` per block (§8.1), the loader passes it as `meta.ui`; the engine writes `.foliwake/types/blocks/<name>.d.ts` from them for editors. Deploy order as for `label`: an older engine refuses the keys.
- **Keys for authoring tools (2026-11-12, same schema version).** Block: `description` (language → text ≤ 4096), `keywords` (language → ≤ 32 words), `group`, `icon` (names `[a-z][a-z0-9-]{0,63}`), `view` (`{kind: card|callout|question|media|list|plain, accent: neutral|info|success|warning|danger|accent}`), `presets` (distinct example ids of `<name>.example.md`, each an example of the file that renders without errors: `BLOCK_PRESET_UNKNOWN` otherwise — at the site code for a missing id, after rendering the examples for one with errors; lengths in code points, like JSON Schema `maxLength`), `editors.<target>` (`{view?, icon?}` only). Field: `help`, `placeholder`, `add_label` (language → text ≤ 1024), `role` (`prompt|setup|answers|explanation|after|data|caption`), `format` (a name, opaque to the engine); on `choices` also `idValues` (answer id → `{label?, icon?, exclusive?, alias?: {variant: id}}`, variants of the block), `variantIds` (2026-11-24: variant → a non-empty list of distinct known ids of `idValues` as that variant names them; in that variant the answers must be exactly these ids, once each, else the warning `BLOCKS_VARIANT_IDS_MISMATCH`, and the block still renders; the labels of the listed ids name answers, in a source plugin, only in the variants that list them) and `itemQuoteLabel` (needs `itemQuote`). Argument: `help`, `placeholder`, `format`. Like `label`, none of them is in a PackField or the signature; they are carried in `blocks.json` (the definitions as written). The site-level file `components/editor.json` (`groups: [{id, label?, icon?}]`, `section: {label?}`, `icons`: a folder under `components/`) is optional, released as a code file and checked (`EDITOR_CONFIG_INVALID`); when it exists, a block's `group` must be one of its groups. Deploy order as for `label`: an older engine refuses the keys.

### 4.8 Page sections (`authoring: blocks-v3`)

A page is a list of sections, on pages with the dialect `blocks-v3`. It inherits blocks-v2 block fields and heading anchors, and is allowed on a page with no site blocks. Older dialects are unchanged: there `---` is a rule. Full design and the migration: the spec "sections of a page".

**Default dialect.** The `authoring` key in [site settings](../../website/reference/site-settings.md) sets
the default for the site's pages. Front matter overrides it. An empty or unknown dialect is an error.
`page check` and `dev` read the working directory's `site.yaml`. Preview, publish and sync use the checked
settings of the code release, reading the captured file only for older releases (releases-delivery.md §3.2).

- The effective dialect is recorded in the entry metadata as `authoring`, and so covered by `entryDigest`: on every entry of a site with a default, and on pages naming `blocks-v3`. A site with no default keeps its entries as they were.
- Kept preview entries are compared with the code's default before they are kept. Code changing the default on a site with live pages is refused (`AUTHORING_DEFAULT_CHANGED`).
- A site with Google Docs or Drupal sources cannot have the default `blocks-v3`.

**Separator.** A root-level thematic break whose source line is exactly `---`, outside any block, as parsed; never found by a line splitter. Code, tables, block quotes, lists and block fields are unaffected. `***` and `___` stay `<hr>`; another break of dashes stays `<hr>` with `SECTION_RULE_NOT_SEPARATOR`; `Title` then `---` stays a heading with `SECTION_SETEXT_HEADING`.

**Metadata.** `:::section-metadata` is reserved and engine-defined. It may appear once per section, as its first child, with its markers as separate paragraphs. Between them the parsed tree holds exactly one paragraph and no other node, and its `key: value` lines are read literally from the source: split at the first colon, whitespace trimmed, no YAML, entities or Markdown. Keys `[a-z][a-z0-9-]*`, at most 20 counting `style` and `id`; values one line, at most 200 characters. `style` is words of the key grammar, normalized to single spaces; `id` follows the heading anchor grammar and shares one namespace with heading anchors, block fields included.

**HTML.** Inside `<main>`, and as the whole of `.plain.html`, sibling wrappers:

```html
<section data-section id="features" data-section-style="features" data-section-kind="theory">…</section>
```

Attribute order: `data-section`, `id`, `data-section-style`, then other keys as written. There are no inner wrappers. An empty section (no content, no metadata: a leading or trailing `---`, two in a row) gets no wrapper (`SECTION_EMPTY`, a warning). Select by attribute, never by tag: `[data-section]`, `[data-component]`.

**Contract status.** Contract 2 is current. It allows pages with and without sections; both have `<div data-component>` blocks. `blocks-v3` compiled for contract 1 is `SECTION_CONTRACT`. Contract 1 releases keep `<section data-component>` and are served as recorded. A site moves to contract 2 only by the whole-site migration (releases-delivery.md §6.12). Contract 2 also allows optional `<header>` and `<footer>` siblings of `<main>`: page content stays inside `<main>` and plain responses stay body only.

**Site chrome (amendment 2026-12-03, compose/5).** The landmarks are emitted only for a code release whose
`site.yaml` has `chrome`. It names a `header`, a `footer` or both, each a page path other than `/`. The shell
records it as `chrome` (releases-delivery.md §7). Every full page then gets, as direct children of `<body>`,
`<header>\n<fragment body>\n</header>` before `<main>` and `<footer>\n<fragment body>\n</footer>` after it.
The fragment comes from the named page of the **same content release**. Composition applies the page's media
URL rules and removes high image priority (§4.2). The stored body and its `.plain.html` keep their hints.
A page's own `header` or `footer` field (front matter or a mapping rule's `metadata`) names another page for that
slot when its value is a page path. Any other value is an ordinary page field. A missing page gives no landmark.
Without `chrome`, documents are byte for byte as compose/4 made them and `header` and `footer` are ordinary fields.

- **Fragment pages** are the pages named by `chrome` or by any page's `header` / `footer` field. They are not pages of their own: the full-page URL answers 404 on preview, live and branch hosts (website history: "not a page of its own"), and query indexes and sitemaps leave them out. Their `.plain.html` is served as for any page (`X-Robots-Tag: noindex`, as every plain response).
- **Heading policy.** A page with the page field `fragment: header` or `fragment: footer` is placed inside other pages: the heading rules of §3.2 (`CONTENT_H1_COUNT`, `CONTENT_HEADING_SKIP`) do not apply to it. Another value of `fragment` is `CONTENT_FRONT_MATTER_FIELD_TYPE`. Links in a fragment page are checked like any page's (`CONTENT_LINK_UNKNOWN_PATH`).
- **Composition** is per request (origin, Worker origin, history, integration review) and in `foliwake dev` (the working pages and the local `site.yaml`); the author's view of one document (`/_foliwake/view/…`) and embedded bodies have no landmarks. `foliwake dev --remote` keeps the remote document's `<header>` and `<footer>` children of `<body>`.
- A fragment that the release's access rules close, or that an emergency restriction covers, is shown on no page.

## 5. URLs, links and local images

### 5.1 Link and URL safety

The scheme is determined after the parser decodes character references and ASCII whitespace/control characters are removed. Scheme matching is case-insensitive.

| `href` in Markdown links | Result |
|---|---|
| Path-absolute (`/questions`), relative (`../x`), fragment (`#top`) | Allowed |
| `http:`, `https:`, `mailto:`, `tel:` | Allowed |
| Protocol-relative `//host/x` | `CONTENT_URL_SCHEME` ("write `https://host/x`") |
| `javascript:`, `data:`, `vbscript:`, `file:`, any other scheme | `CONTENT_URL_SCHEME` error |
| Path-absolute link that matches no page path and no reserved prefix | `CONTENT_LINK_UNKNOWN_PATH` warning |
| A link inside the text of another link | `CONTENT_LINK_NESTED` error (below) |

**Before the first code release (2026-12-15).** A site without any live release has no code that could declare
reference kinds (§3.7). Its sync reports a link to `kind:value` as the warning `REFERENCE_UNKNOWN`, when `kind` is a
valid kind name (§3.7) and not `javascript`, `data`, `vbscript` or `file`; those and every other scheme stay
`CONTENT_URL_SCHEME` errors. The link is never rendered as one, and the preview, which brings the code, checks it by
the rules above.

The sanitizer schema mirrors this list as `protocols.href = ['http','https','mailto','tel']`. Image `src` values are always produced by the media mapping, never copied from author text.

**Nested links (2026-10-21, owner; CM-15 exception).** HTML does not allow `<a>` inside `<a>`. CommonMark never nests one inline link in another: in `[a [b](/x) c](/y)` the outer brackets are text and only `b` is a link, and `[a [b] c](/y)` (no definition for `b`) is one link whose text is `a [b] c`. Both keep rendering as before. An **autolink** (`<https://…>`, `<a@example.com>`), however, is parsed inside link text, also through emphasis or strong and inside reference-style links: `[a <https://e.com> b](/y)`, `[a *<https://e.com>* b](/y)`, `[**<https://e.com>**](/y)`, `[a <https://e.com> b][r]`. Before this rule those rendered a nested `<a>`. Now every link that has a link ancestor in the mdast is a `CONTENT_LINK_NESTED` **error** at the inner link's line and column (in lesson `body`, §4.5, the file position inside the field, with `field` set). The page is not rendered or published, like any other content error. Nothing is repaired: neither link is removed, unwrapped or turned into text; the author moves the inner link out of the link text or removes one of the links. An image inside a link (`[![alt](./x.jpg)](/y)`) is not a link and stays allowed. This is an intentional behaviour change that fixes invalid HTML, not a silent tightening (CM-15; the document model proposes the equivalent `DOCUMENT_NESTED_LINK`). Defence in depth: the renderer asserts that no `<a>` in the generated body, component output included, has an `<a>` ancestor and throws a generator bug otherwise; the sanitizer alone would not remove a nested link. No component emits an `<a>` of its own: hero and accordion strings are plain text, and the only links in component output come from lesson `body` Markdown, which the same check covers.

### 5.2 Local image references

Image references appear in the hero `image.src` field and in Markdown `![alt](path)`. The same rules apply to both.

1. The reference MUST be a relative reference: no scheme, no leading `/`, no `?` or `#`. Otherwise `CONTENT_IMAGE_PATH`. Remote images are deferred.
2. Percent-decode the reference, then resolve it against the **directory of the source file**. A control character
   (C0, DEL or C1), written as it is or as an escape such as `%0D`, → `CONTENT_IMAGE_PATH` (2026-12-15).
3. The resolved real path (symlinks followed) MUST be inside the real path of the content root → otherwise `CONTENT_IMAGE_OUTSIDE_ROOT`.
4. It MUST be an existing regular file whose on-disk name matches the reference case exactly, even on case-insensitive filesystems → otherwise `CONTENT_IMAGE_NOT_FOUND`.
5. Allowed extensions (case-insensitive): `.jpg .jpeg .png .gif .webp .avif` → otherwise `CONTENT_IMAGE_TYPE`. An SVG
   beside a page is refused; one of the media catalog is shown (media-catalog.md §8.3).
6. Markdown `![](x.jpg)` with empty alt → `CONTENT_IMAGE_ALT_MISSING` warning, rendered with `alt=""`. One or more
   ordinary spaces (U+0020) and nothing else between the brackets, `![ ](x.jpg)`, are the explicit decorative choice
   (2026-12-15): no warning, and the HTML has `alt=""`, without the spaces. Other blanks (a tab, a line break, a
   non-breaking space) say nothing: the warning, and `alt=""`. The same holds for images in blocks and in their text.
   Component YAML does not follow this rule: `alt` is a required key there, `""` is the explicit decorative choice,
   and any other value is rendered as written.
7. A link with no text whose pictures are all decorative (`[![ ](x.jpg)](/page)`, also `[](/page)`) has no name for a
   screen reader → `CONTENT_LINK_UNNAMED` warning (2026-12-15); the HTML is unchanged. The same holds for links to
   data files, also in the text of a site block, for links in the Markdown fields of a `lesson`, and for a reference
   to a term that is rendered as a link (§3.7), `[](kind:value)`. A term without `href` is no link and needs no name.

**Published URL mapping is separate.** Content generation receives `mediaUrl(sourceRelativeToContentRoot) → string`.

- Local mode: `/media/` followed by the path, with each segment percent-encoded. `images/road.jpg` → `/media/images/road.jpg`.
- Publication mode: defined by releases-delivery.md.

The body hash covers the mapped URLs. File size and decode limits are deferred.

**Media provider.** Content generation receives a media provider (`src/media`) instead of `mediaUrl`: `describe(source) → {ok, width, height, src, srcset: [{width, url}]}` or `{ok: false, code, message}`. The path rules 1–6 above still run first, in `src/content`.

7. Every image is served only as `sharp` re-encodings in its own format (EXIF orientation applied; EXIF, XMP, IPTC and ICC metadata stripped). The original file is never served or published, but for an SVG of the media catalog, which is published as it is (media-catalog.md §8.3). Variant widths and the `<img>` form are in 4.2.
8. Limits: the file is at most its image limit (20 MiB by default; a site with `files` may lower it with
   `files.limits.image.maxBytes`, an installation may raise its ceiling, §5.3 registry v2 amendment) and decodes to at most 40 megapixels (every frame counts), otherwise `CONTENT_IMAGE_TOO_LARGE`. A file that cannot be fully decoded, or whose content is not the format its extension names, → `CONTENT_IMAGE_DECODE`. Both are errors at the reference's position (for the hero, field `image.src`).
9. Local mode uses `/media/<encoded path>?w=<width>` for each variant and requires `w`. Publication uses
   `/media/<sha256 of the variant bytes>.<ext>` for each retained file (§4.2) and lists its key in `media`.
   The same input and `sharp`/libvips version produce the same bytes.

**Art keys (amendment 2026-11-29, branch `feat/git-markdown-drive-art`, not accepted).** A reference may also be an
art key: `art:<key>`, e.g. `![A can beside a bed.](art:watering/can-near-bed)`, a stable name by meaning that
survives moving the page or reorganising the picture store (`src/content/art-keys.ts`).

10. A key is lower-case words of `[a-z0-9_-]` separated by `/` (at most 10 levels, 200 characters), no extension, no
    country. Any other `art:` text → `CONTENT_IMAGE_PATH`.
11. It resolves in the reserved folder `_art/` of the page's source root (the content root; in a combined
    multi-source root, the page's own `<source-id>/` folder, never another source's or the root's), by the page's
    `country` field (from the source's mappings or the front matter, a 2–3 letter lower-case code): first
    `_art/<country>/<key>.<ext>`, then
    `_art/default/<key>.<ext>`, for any extension of rule 5. Neither → `CONTENT_IMAGE_NOT_FOUND` ("Art key … is
    unknown"); two files for one key and variant → `CONTENT_IMAGE_PATH`. The file found is then checked and served
    by rules 3–9 like any local image (`/media/_art/…` locally, `/media/<sha256>` when published).
12. Who fills `_art/`: a source plugin that knows the keys (git-markdown with `driveImages`: its art manifests,
    content-source-plugins.md §6), `foliwake art pull` for local work, or plain files in any local folder. Every
    other rule of this section still holds for paths; relative paths keep working.

**Pictures of the media catalog (amendment 2026-12-26, [media-catalog.md](media-catalog.md) §6).** Wherever an image
path stands (a Markdown image, a component image field, the page field `image`), a reference may name an item of the
site's media catalog: `asset:<path>` or `asset:~<item id>`.

13. The content generator knows the scheme; which item and version a reference means is told by the build's resolver. A
    build without a catalog (block examples) refuses it: `CONTENT_ASSET_UNAVAILABLE`. A plugin's own page check looks
    only at the form of the reference.
14. Rules 7–9 hold for the picture: only variants are served, under the same limits. A missing alt text is the item's
    own (media-catalog.md §6).
15. A page with items lists its uses, their versions and the items its names mean; those items join its input digest.
    It also lists every name it holds, shown or not.
    A cached page is reused only while each reference resolves to the same item, version and alt text.

### 5.3 Data links (amendment 2026-12-12)

Only on a site with the `files` setting (`data` is its older name, an alias). A link (not an image) whose relative
path names a local file with the extension of a kind of the engine's kinds registry (`src/files/kinds.ts`) is a data
link. The kinds:

| Kind | Extensions | Media type | Limit (default / default ceiling) | Check | On |
| --- | --- | --- | --- | --- | --- |
| `geojson` | `.geojson` | `application/geo+json` | 5 MB / 50 MB | whole: UTF-8 RFC 7946 shape, WGS84 ranges, no `crs`; counts features | always |
| `audio` | `.mp3` | `audio/mpeg` | 20 MB / 200 MB | head (3 bytes): MP3 signature (ID3 tag or frame sync) | always |
| `text` | `.csv` `.json` `.txt` | `text/csv`, `application/json`, `text/plain` | 5 MB / 50 MB | whole: UTF-8 | only with `files.allow: ["text"]` |
| `indexed` | `.fwix` | `application/vnd.foliwake.fwix` | 100 MB / 2 GB; over 64 MiB only by upload and pointer | stream: the first 64 KiB, then every page, block and payload ([indexed-file.md](indexed-file.md) §8.2) | only with `files.allow: ["indexed"]` |
| `video` | `.mp4` | `video/mp4` | 100 MB / 2 GB; over 64 MiB only by upload and pointer | stream: the file type box within the first 256 bytes, then the header of every box (videos amendment below) | only with `files.allow: ["video"]`, also for the media catalog |

**Registry v2 amendment (2026-12-13).** A kind is policy: its default limit and default ceiling, whether a site must
allow it, its delivery (releases-delivery.md §2.1) and, for `image`, that its files are re-encoded into variants.
A format is what the bytes are: one extension (plus true aliases), one media type, one check, run as `whole` (every
byte), `head` (the first bytes only), `stream` (indexed files amendment below) or `none`. The limit of a file is the
site's `files.limits.<kind>.maxBytes`, or the kind's default, held to the installation's ceiling (its own top-level
`files.limits.<kind>.maxBytes`, by default the kind's ceiling); a kind checked `whole` has a ceiling of at most 64 MiB.
A file over its limit is `CONTENT_DATA_TOO_LARGE`, and the message names the site's limit and the ceiling. `image` is a
registry entry that no data link matches: image links keep §5.2. A site without the new keys gets exactly the entries,
HTML and records it got before.

No kind is a type a browser runs or renders as a page (HTML, SVG, scripts, WebAssembly); such a type cannot be
allowed. The path follows rules 1–4 of §5.2 with `CONTENT_DATA_*` codes. The file is checked by its kind; its
companion record `<file>.companions.json`, when present, names prepared files next to it (`data-companions/1`, kind
`shapefile-zip`), which are checked by name, suffix and size (5 MB) only and never appear in the HTML.

- Local mode: `href="/media/<encoded path>"`. Publication mode: `href="/media/<sha256 of the bytes>.<ext>"`; the
  file and its companions are stored as they are (releases-delivery.md §3.1 `metadata.files`).
- The link gets `type="<media type>"`, `data-file="<kind>"` and `data-file-name="<base name>"`, allowed by the
  sanitizer only on pages that have data links.
- **File name amendment (2026-12-15).** `data-file-name` is the last segment of the file's path in the content: never
  a folder or a path, percent-escapes of the link decoded, letter case and Unicode form as on disk, escaped like any
  attribute value. It is the same in local and publication mode, where the `href`s differ. For a file behind a pointer
  it is the name the page links (`talk.mp3`), not the pointer's (`talk.mp3.ptr`). Only the engine writes it. It is no
  key: two files in different folders may share a name. The page's source digest covers it (the Markdown bytes and the
  paths of the data inputs), so a rename with the same bytes is a change of the page. A release made by an earlier
  engine has no such attribute until its pages are published again. The digest covers sources, not the engine, so
  `page changes` reports such a page as `unchanged` and `page changes --changed` omits it. A name never holds a
  control character: the path rules (§5.2, rule 2) refuse the link with `CONTENT_DATA_PATH`.
- **Files of the media catalog (amendment 2026-12-28).** A link `[text](asset:<path>)` names an item of the site's media
  catalog that is no picture ([media-catalog.md](media-catalog.md) §6). It gets the same attributes and the address of
  publication mode (in `foliwake dev` one of its own, media-catalog.md §6.2), with or without the `files` setting. An item of the kind `file` has `data-file="file"` and
  `download`. Nothing else of this section applies to it.
- A page depends on each data file it links, its record and its companions: an edit of any of them is a change of
  the page (its source digest, `page changes`, a sync's item digest, the page cache). The page cache also depends
  on the absence of a record and on an MP3's narration sidecar (`<file>.mp3.source.json`), and keeps the setting in
  its context only when the setting is on. A page with any `CONTENT_DATA_*` diagnostic but
  `CONTENT_DATA_NOT_ALLOWED` (told from the link and the setting alone) is not cached.
- A source plugin is told the extensions (`ReadPageRequest.dataExtensions`, and at `create()` time
  `SessionContext.dataExtensions`) and offers each data file, an MP3's narration sidecar, the record and the
  companion files it names as media (plugin helpers `dataMediaFiles`). Sources that do: `local-markdown`,
  `git-markdown`. Others do not yet (website/reference/limitations.md).
- A new kind is one entry of the registry plus a row per format in `@foliwake/release-formats/data-files`
  (`DATA_FILE_FORMATS`: media type and delivery); the engine refuses to start when the two disagree.
- A source plugin is not told the limits: before it reads, it holds a data file to its kind's default ceiling (plugin
  helpers `dataMaxBytesOf`, `dataLimitOf`, and the job's media limit), and the engine holds what was acquired, and its
  sync render, to the site's limits (sync option `dataLimits`, engine-side only).


**Kinds the site does not take (2026-12-16).** A relative link whose extension belongs to a data kind that the site
does not take (an `allow` kind missing in `files.allow`, or any data kind without `files`) stays an ordinary link with
the HTML it had. In running text it gets the warning `CONTENT_DATA_NOT_ALLOWED`; in a `text`, `list` or `choices`
field of a site block it is `BLOCKS_INLINE_UNSUPPORTED` with the same message and fix, which name the file, the kind
and the setting. The file itself is not looked for: a sync does not have it.

**Videos amendment (2026-12-28).** The kind `video`: an MP4 file, checked as a `stream` format by the headers of its
boxes (`src/files/mp4-boxes.ts`), so nothing is decoded and little of the file is read, wherever its index stands.

- Taken: a file type box of at most 256 bytes at the start, with a brand of the MP4 family as its own or among the
  compatible ones; then boxes that fill the file to its last byte, exactly one `moov` among them, and in it a track whose
  handler is `vide`. A size may be told in 64 bits, and the last box of the file may leave its size open (0).
- Refused with `CONTENT_DATA_INVALID`: anything else, such as a file that was cut off, one with sound alone, a box longer
  than the one around it, a box without a size inside another one, and a file of more than 100,000 boxes.
- Not said: whether the file holds any pictures or all of them, which codec the pictures have, whether the index is at
  the start, whether a browser can play the file.
- A video is not held whole in memory, apart from small ones in the cases media-catalog.md §8.2 names (`streamedOnly`
  of its delivery).

A relative link to an `.mp4` file on a site that does not name the kind keeps the HTML it had before there was the kind,
and gets the warning of the paragraph above.

**Indexed files amendment (2026-12-15).** The kind `indexed` and a fourth way to check a format, `stream`: the first
`headBytes` bytes, then the whole file in pieces and bounded memory (`src/files/check-format.ts`). The first bytes
refuse a file early and never accept one: the header, the meta and the root index may be good while a block behind
them is damaged. So the engine reads the whole file on every path: the page checks (`page check`, `foliwake dev`, a
sync, preview, publish), the local copy beside a pointer, an upload, and an object of the store without a receipt. A
receipt for `.fwix` means the whole check passed.
A `.fwix` file over 64 MiB that lies in the content itself is `CONTENT_DATA_TOO_LARGE` whatever the limits say, because
the page render would wait minutes for the whole check; it is uploaded and linked through a pointer. The check also
stops, with the same code, at 1 GiB of unpacked records, or 8 times the file if that is more.
A damaged file is `CONTENT_DATA_INVALID` with the rule it breaks, never a key or a value.

The whole check runs on a thread of its own (`src/files/check-pool/`), two at most in one engine process. A check may
spend seconds in one call, so it never runs where requests are answered, and ending its thread is how it is stopped:
180 seconds after it started (reading an object of the store is part of it), when the client that waits for it goes
away, or when its sync is cancelled. A preview or a publish cannot be cancelled while it checks; the 180 seconds end it.
A sync, a preview and a publish wait for a free thread; an upload never takes the last one and is refused when eight
already wait. A check that ends without a verdict (out of time, a crashed thread) is never a pass: a page gets the
problem `CONTENT_DATA_UNCHECKED` and is not cached, a pointer `CONTENT_POINTER_UNVERIFIED`, an upload a `503`
(files-api.md). The other kinds are small enough to be checked in memory on the main thread.

A stored `.fwix` object over 64 MiB is accepted by its receipt alone, with `FOLIWAKE_VERIFY_EXISTING=1` too: a forced
check of it could not be told from the receipt that is already there. The sync, preview or publish that asks about it
never checks it; without a receipt its pointer is refused with `FILE_NOT_VERIFIED`. Its whole check runs after the
upload, apart from every request, on a third thread with its own time and one file at a time
(`src/files/upload/large-checks.ts`, files-api.md). `page check` holds a copy of it beside its pointer to the pointer's
size and SHA-256 and check its first 64 KiB only: a convenience, no proof.

**Pointer files amendment (2026-12-14, file-layer slice 4d).** A data link's path `P` may be stood for by a pointer
file `P.ptr` beside the place of `P`: canonical JSON, at most 1 KiB, exactly `{"schema": "foliwake-pointer/1",
"sha256", "bytes", "type"}`, one trailing newline (`src/files/pointer.ts`). Resolution: `P.ptr` exists → the file is
the blob it names (a real `P` beside it is never handed over by a source; locally it is used only when its size and
SHA-256 match, else `CONTENT_POINTER_MISMATCH`); else `P` (as before). The pointer's `type` must be the media type of
the format of `P`'s extension and its `bytes` within the kind's limit on the site (`CONTENT_POINTER_INVALID`,
`CONTENT_DATA_TOO_LARGE`). A preview or publish asks the site's store for `media/<sha256>.<ext>`: present with that
size and a validation receipt (an object without one is checked once) → accepted, nothing uploaded; another size →
`CONTENT_POINTER_INVALID`; absent → `CONTENT_POINTER_BLOB_MISSING`. A sync asks the store the same way before its
snapshot can be selected (a store it cannot ask: `CONTENT_POINTER_UNVERIFIED`, nothing selected). `page check` and
`foliwake dev` do not ask it; dev serves a file beside a pointer, whole or by range, only while it is the pointer's
blob (404 otherwise; a whole GET and other forms that a file sent in parts only refuses are answered `403` from its
size, before its bytes are compared). Of a `.fwix` over 64 MiB it checks the first bytes only, as `page check` does;
without a pointer such a file is a 404 for every request. A pointer must be exactly the canonical bytes the writer
makes. A source offers `P.ptr` as the data link's media (plugin helpers `dataMediaFiles`; `.ptr` is JSON, at most 1
KiB) and the engine accepts it as a sixth media class. The page's input is the pointer file, not the blob: a new
pointer is a change of the page, an edit of a real file beside it is not. Pages without pointers are unchanged.

## 6. HTML safety summary

- Author text from Markdown text nodes and from YAML strings becomes hast **text** or attribute values only. The serializer escapes it. No author string is ever parsed as HTML.
- Raw HTML in Markdown is an error. `remark-rehype` runs with `allowDangerousHtml: false`, which is its default.
- No authored value can create elements, attributes, event handlers, styles, IDs or classes. Classes come only from component names (validated) and `language-*` on code. The `lang` value is restricted to `^[A-Za-z0-9_+-]+$`; a code fence with any other `lang` renders without a class.
- `rehype-sanitize` runs last. The project schema permits
  `h1 h2 h3 h4 h5 h6 p a img ul ol li blockquote pre code em strong br hr section div details summary`
  and the lesson additions below. It allows `href` and `title` on `a`, and `src`, `srcset`, `sizes`, `width`,
  `height`, `alt` and the fixed loading hints in §4.2 on `img`. The media provider supplies responsive attributes.
  It also allows `start` on `ol`, `class` on `section` and `code`, and `data-component`, `data-field` and `data-item`.
  Sanitization must leave generated HTML unchanged (§4.4).
- Contract 2: the block allowances below on `section` are on `div`; `section` allows only the validated section properties (§4.8).
- Lesson component (§4.5): `data-lesson-id` on `section`; `data-item` and `data-step-id` on `li`; `method` (value `dialog` only), `data-question-id` and `data-correct` on `form`; `data-item` and `data-option-id` on `label`; `type` (value `radio` only), `name` (value `answer` only) and `value` on `input`; `data-option-id` on `dt`. Every ID-valued attribute must match the source-ID pattern. No `action`, `for`, `id`, `button`, `select` or `textarea` is allowed. The lesson strings are still text nodes or attribute values; `body` Markdown is checked by node type before rendering (§4.5).
- 2026-10-25 amendment (fence-form question, §4.6): `data-question-id` (source ID), `data-select` (`single` or `multiple` only) and `data-version` (`1` only) on `section`; `type` on `input` also allows `checkbox`; `data-correct` on `form` allows one or more source IDs separated by single spaces. All additive; generated only from validated values.
- 2026-11-16 amendment (tables, §3.6): the elements `table thead tbody tr th td`; `data-table` on `div`; `scope` (value `col` only) on `th`; `data-align` (`left`, `center` or `right` only) on `th` and `td`. Generated from the parsed table only; authors cannot write these elements (raw HTML is rejected).
- 2026-11-16 amendment (inline references, §3.7), site schema only (the legacy schema of contract 1 does not change): `class` (`ref` and `ref-<kind>` of the kinds the page uses), `title` and `data-ref` (`^[a-z][a-z0-9-]*:\S{1,64}$`) on `img`; `class` and `data-ref` on `a`; `class` (also `ref-unknown`), `title` and `data-ref` on `span`; `class` `ref-unknown` and `data-ref` on `code`. A page that uses a reference is rendered with the site schema. Generated from the table and validated values only.
- YAML cannot execute: no custom tags, no aliases (which also blocks alias expansion bombs), and no JavaScript-specific types.

## 7. Diagnostics

### 7.1 Format

~~~json
{
  "code": "COMPONENT_FIELD_UNKNOWN",
  "severity": "error",
  "file": "content/questions.md",
  "line": 12,
  "column": 5,
  "component": "accordion",
  "field": "items[0].titel",
  "message": "Unknown field \"titel\" in accordion item.",
  "fix": "Did you mean \"title\"? Allowed item fields: title, answer."
}
~~~

- `component` and `field` are `null` when not relevant.
- `field` uses dotted and indexed notation (`image.src`, `items[1].answer`). Indexes are 0-based.
- Terminal form (one line, then the fix indented):

~~~text
content/questions.md:12:5 error COMPONENT_FIELD_UNKNOWN accordion items[0].titel: Unknown field "titel" in accordion item.
    fix: Did you mean "title"? Allowed item fields: title, answer.
~~~

- **Severity:** an `error` prevents rendering that page (the local server shows the diagnostics page instead) and blocks publication. A `warning` does not block either.
- Codes are stable. Message wording may improve; the meaning of a code may not change.

### 7.2 Positions for missing values

| Problem | Position |
|---|---|
| Missing field | Start of the owner mapping (the component's first key line, or the item's `-` content) |
| Duplicate key | The second key |
| Wrong type or empty value | The value node |
| Page-level problems (H1 count, empty file) | 1:1, or the second `h1` for `CONTENT_H1_COUNT` |

### 7.3 Code catalogue

| Code | Sev. | Meaning |
|---|---|---|
| `CONTENT_ENCODING` / `CONTENT_FILE_TOO_LARGE` / `CONTENT_READ_FAILED` | error | File cannot be used |
| `CONTENT_EMPTY_FILE` | error | Empty or whitespace only |
| `CONTENT_FRONT_MATTER_MISSING` / `CONTENT_FRONT_MATTER_NOT_MAPPING` | error | Front matter absent or wrong shape |
| `CONTENT_FRONT_MATTER_FIELD_MISSING` / `_UNKNOWN` / `_TYPE` / `_LIMIT` | error | Front matter key and page field rules (2.2) |
| `CONTENT_FRONT_MATTER_FIELD_SUSPECT` | warning | A page field one edit away from a known key or a path mapping's field (2.2) |
| `CONTENT_PATH_OVERRIDES_MAPPING` | warning | The front matter's `path` replaces the path a path mapping gives (2.2) |
| `SOURCE_PATH_UNMAPPED` / `SOURCE_MAPPING_VALUE_INVALID` | error | No path mapping rule of the source matches the file / a captured value breaks its rules (2.2; content-source-plugins.md §5.1) |
| `MAPPINGS_RULE_UNUSED` / `MAPPINGS_RULE_SHADOWED` | warning | `source mappings check` only: a path mapping rule fits no document / earlier rules take every document it fits (content-source-plugins.md §5.1) |
| `CONTENT_ID_INVALID` / `CONTENT_PATH_INVALID` / `CONTENT_PATH_RESERVED` | error | 2.2–2.3; `fix` carries the suggestion |
| `CONTENT_ID_DUPLICATE` / `CONTENT_PATH_DUPLICATE` | error | 2.4 |
| `YAML_SYNTAX` / `YAML_DUPLICATE_KEY` / `YAML_UNSUPPORTED` | error | 3.4 (front matter or component) |
| `CONTENT_H1_COUNT` | error | Not exactly one `h1` |
| `CONTENT_LANG_INVALID` | error | Front matter `lang` is not a language tag (2.2) |
| `CONTENT_HEADING_SKIP` | warning | 3.2 |
| `CONTENT_HEADING_ID_INVALID` | error | 4.7 |
| `CONTENT_HEADING_ID_DUPLICATE` | error | 4.7 |
| `CONTENT_HEADING_EMPTY` | error | 4.7 |
| `CONTENT_RAW_HTML` | error | 3.1 |
| `CONTENT_TABLE_RAGGED` / `CONTENT_TABLE_EMPTY` / `CONTENT_TABLE_MALFORMED` | warning | 3.6: a row with another cell count than the header (normalised) / a table without body rows or text / table-like text GFM did not accept |
| `CONTENT_URL_SCHEME` | error | 5.1 |
| `CONTENT_LINK_UNKNOWN_PATH` | warning | 5.1 |
| `CONTENT_LINK_NESTED` | error | 5.1: a link inside the text of another link (2026-10-21) |
| `CONTENT_IMAGE_PATH` / `_OUTSIDE_ROOT` / `_NOT_FOUND` / `_TYPE` | error | 5.2 |
| `CONTENT_IMAGE_ALT_MISSING` | warning | 5.2 |
| `CONTENT_ASSET_INVALID` / `_UNKNOWN` / `_KIND` / `_TOO_LARGE` | error | 5.2 rule 13: no valid reference to the media catalog, no such item, an item of a kind the place does not take (no picture where one is shown, a picture in a link), a picture over the site's image limit |
| `CONTENT_ASSET_NOT_LINKED` | error | A link to a file of the media catalog that the page's HTML does not have, because what it stands in leaves it out (media-catalog.md §6) |
| `CONTENT_ASSET_REBOUND` | error | At sync: a reference would mean another item than in the selected snapshot (media-catalog.md §6.1) |
| `CONTENT_ASSET_UNAVAILABLE` | error | 5.2 rule 13: a build without a catalog |
| `CONTENT_ASSET_DRAFT` | error | Only in `foliwake dev`: a file of the drafts folder claims the name and cannot be shown for it (media-catalog.md §6.3) |
| `CONTENT_ASSET_UNCHECKED` | warning | In a working folder: an item could not be looked up (media-catalog.md §6.2) |
| `CONTENT_LINK_UNNAMED` | warning | 5.2: a link without text whose pictures are all decorative |
| `CONTENT_IMAGE_TOO_LARGE` / `CONTENT_IMAGE_DECODE` | error | 5.2 rule 8: over the image limit (20 MiB by default) / 40 MP, or not decodable as its declared format |
| `COMPONENT_FENCE_INFO` / `COMPONENT_FENCE_NESTED` | error | 3.3 |
| `COMPONENT_FENCE_CASE` | warning | 3.3 |
| `MARKDOWN_BLOCK_AS_TEXT` | warning | 4.7: a block marker that the page shows as text: glued to other text, indented, in a list or quote (`blocks-v2`, `blocks-v3`), or any on a page without `authoring` (said once). Only for a block of the site, `section-metadata`, or a name that a `:::` of its own closes further down; another `:::` is text. Never in code. The HTML is unchanged |
| `COMPONENT_NOT_MAPPING` / `COMPONENT_NAME_MISSING` / `COMPONENT_NAME_UNKNOWN` | error | 3.4 |
| `COMPONENT_FIELD_MISSING` / `_UNKNOWN` / `_TYPE` / `_EMPTY` / `COMPONENT_LIST_EMPTY` | error | Schema rules (4.2–4.3, 4.5) |
| `COMPONENT_LIST_TOO_SHORT` | error | 4.5: a non-empty list with fewer entries than required (fewer than two answer options) |
| `COMPONENT_ID_INVALID` / `COMPONENT_ID_DUPLICATE` | error | 4.5, 4.6: a source ID with other characters, or used twice in its scope (4.6: a question ID twice on one page) |
| `COMPONENT_REFERENCE_UNKNOWN` | error | 4.5, 4.6: `correct` names no option of its question |
| `COMPONENT_MARKDOWN_UNSUPPORTED` | error | 4.5: Markdown outside the lesson `body` subset |
| `COMPONENT_VERSION_UNSUPPORTED` | error | 4.6: a fence `question` `version` other than `"1"` |
| `COMPONENT_FIELD_VALUE` | error | 4.6: a string outside a field's fixed values (`select`) |
| `COMPONENT_QUESTION_CORRECT_MULTIPLE` | error | 4.6 (and the `:::question` block): more than one correct answer on a single-answer question |
| `COMPONENT_QUESTION_LANGUAGE` | error | 4.6 (and the block): the page language has no question text (supported: `ru`, `en`, `ka`) |
| `CODE_DESCRIPTOR_INVALID` / `CODE_ASSET_MISSING` / `CODE_SCHEMA_NOT_DECLARED` | error | `page check` only (8.1): bad descriptor, a declared file that does not exist, or a schema name absent from the descriptor |
| `CODE_ASSET_UNDECLARED` | warning | For example, `hero.js` exists but the descriptor says `js: false` |
| `SECTION_SETEXT_HEADING` / `SECTION_RULE_NOT_SEPARATOR` | warning | 4.8 |
| `SECTION_METADATA_MALFORMED` / `_POSITION` / `_KEY` / `_VALUE` | error | 4.8 |
| `SECTION_ID_DUPLICATE` | error | 4.8: a section `id` repeats, or collides with a heading anchor |
| `SECTION_EMPTY` | warning | 4.8: an empty section (a leading or trailing separator, two in a row); it is not rendered (2026-11-16, was an error) |
| `SECTION_METADATA_ONLY` | error | 4.8: a section with metadata and no content (was `SECTION_EMPTY` until 2026-11-16) |
| `ACCESS_MARK_INVALID` / `_UNREAD` / `ACCESS_RIGHT_UNKNOWN` / `ACCESS_NOT_CONFIGURED` / `ACCESS_ONLY_INVERSE` / `ACCESS_UNSUPPORTED` | error | [reader-access.md](reader-access.md) §2: the mark `{access=…}` of a closed block |
| `ACCESS_MARK_AS_TEXT` | warning | [reader-access.md](reader-access.md) §2: what looks like a mark stands in code, so the page shows it |
| `ACCESS_LINK_LOST` | warning | [reader-access.md](reader-access.md) §2: a link to a place that one version of the page does not have |
| `SECTION_CONTRACT` | error | 4.8: a `blocks-v3` page compiled for contract 1 |
| `SITE_CONFIG_INVALID` | error | 4.8: `site.yaml` is invalid (`page check`; refuses a code release) |
| `TEMPLATE_UNKNOWN` / `TEMPLATE_PATH` / `TEMPLATE_BLOCK` | error | §13 page rules (`TEMPLATE_MISSING` was removed 2026-11-15) |
| `TEMPLATE_DEFINITION_INVALID` | error | §13: a template folder or definition is invalid (`page check`; refuses a code release) |
| `REFERENCE_UNKNOWN` | warning | 3.7: the value is not in the page's set; shown as marked code, with a "Did you mean" fix |
| `REFERENCE_VALUE_INVALID` | warning | 3.7: the value does not match the table's `pattern`; shown as ordinary code |
| `REFERENCE_SET_MISSING` / `REFERENCE_SET_UNKNOWN` | error | 3.7: the page has no `by` field / its value names no set (once per kind and page) |
| `REFERENCES_TABLE_INVALID` / `REFERENCES_IMAGE_MISSING` | error | 3.7: a table breaks the format or a limit / names an image the release does not have (`page check`; refuses a code release) |

Browser-side loader codes (8.4) use the `LOADER_` prefix and appear in the console, not in content diagnostics.

## 8. Components in the browser

### 8.1 Asset descriptor: `components/components.json`

~~~json
{
  "htmlContract": 1,
  "components": {
    "hero": { "css": true, "js": false },
    "accordion": { "css": true, "js": true },
    "lesson": { "css": true, "js": true }
  }
}
~~~


- 2026-11-12: an entry may also have `ui` (UI language → key → non-empty text), the block's labels; the engine's generated descriptor copies it from the block definition (§4.7), and the loader passes it to `init` as `meta.ui` (§8.2).
- 2026-11-19: the descriptor may also have a top-level `blocks`: `{"entry": "scripts/blocks.js", "contract": 2, "eventPrefix": "demo"}`, the module an embedding app (`@foliwake/next`) loads to enhance blocks, the major of the blocks contract it implements (`foliwake-blocks/<contract>`) and the prefix of its events. `entry` is 2–8 segments of `[A-Za-z0-9_.-]`, the first one `scripts`, `components` or `_foliwake`, ending in `.js` (the SDK's `app.blocks.entry` rule), and must be a file of the release; `contract` is a positive integer; `eventPrefix` is `[a-z][a-z0-9-]`, at most 32 characters; no other keys. The origin names it on `.plain.html` responses as `X-Foliwake-Blocks` (releases-delivery.md, plain HTML URLs). The site's own loader ignores it. A site with a generated descriptor has no `blocks` (see `website/reference/limitations.md`).
- `css` and `js` are booleans. The file paths are fixed by convention: `components/<name>/<name>.css` and `components/<name>/<name>.js`. A component with both values false is allowed.
- The descriptor is the **only** asset-discovery mechanism. The loader never requests an undeclared file, and never probes for a file and treats a 404 as "not present". A CSS-only hero therefore causes no `hero.js` request.
- The same file, with the same relative layout, serves local development and a versioned code release. The loader resolves every URL against its own location (8.3), so neither the descriptor nor component code contains absolute or environment-specific URLs.
- Validated by the `page check` command and by the code-release step: valid names, boolean values, declared files exist, every content schema name is declared, and `htmlContract` matches the generator's version.
- Component schemas (sections 4.2–4.3) live with the content generator. The descriptor carries no schemas.
- `question` (the `:::question` block and the fence form, §4.6) is not a catalogue name: only frontends of sites that use it declare it.

### 8.2 Module contract

Canonical form: the **default export**, a function named **`init`**, taking the component root element.

~~~js
// components/accordion/accordion.js (illustrative signature only)
export default async function init(root) { /* enhance root; return nothing */ }
~~~

- `init(root)` receives the `<div data-component="…">` element (on a contract 1 release, `<section data-component="…">`). It may return `undefined` or a Promise that resolves to `undefined`. Any return value is ignored.
- 2026-11-11 (additive): the loader of `foliwake create` projects calls `init(root, host)`, with `host` the page's minimal `BlockHost` of the blocks contract (`docs/contracts/blocks-contract.md` §2: `shell: 'foliwake'`, `channel` from `data-env`, `mode: 'practice'`, `lang`, `theme`, `reducedMotion`, a never-aborted `signal`, `keyOf`, `has()` true only for `signal` and `channel`; frozen, one object per page). A module that takes only `root` is unaffected; a block that reads only what this host has also works under an app's host (`@foliwake/react`).
- 2026-11-12 (blocks contract `foliwake-blocks/2`): the page host is the core one: `contract` `{major: 2, minor: 0}`, no `mode` and no `policy` (they belong to the site or to an extension such as `/assessment`).
- 2026-11-12 (block-kit, `meta`): the loader calls `init(root, host, meta)`; `meta` (frozen) is `{name}` plus `ui` when the descriptor's entry has it (§8.1: the block definition's `ui`). A default export that carries a `block` name (block-kit's `defineBlock('<name>', …)`) other than its folder → `LOADER_BLOCK_NAME_MISMATCH`. This is a run-time check only: `page check` and `code prepare` do not guess the name from the source (no JavaScript parser; comments, strings and template literals make a text scan uncertain).
- A component signals failure by throwing synchronously or by returning a rejected Promise. The loader catches both.
- Components MUST read fields by name: `root.querySelector(':scope > [data-field="items"]')`, then items with `:scope > [data-item]`. They must never use positional children such as `root.children[0]`.
- Components MUST enhance, not replace. Main content stays in the DOM. Build new UI first and attach it last, so that a failure partway through leaves the original content usable. Components must not remove or hide authored text before they succeed.
- Imports MUST be relative (`./helper.js`, `../../scripts/util.js`), never root-absolute (`/components/…`), so that they stay inside the page's code release.
- A missing default export, or a default export that is not a function → `LOADER_INIT_INVALID`.
- 2026-12-06: a default export that declares another major of the blocks contract (`init.contract`, which block-kit's `defineBlock` sets to 2) → `LOADER_BLOCK_CONTRACT`; no declared major is accepted. The engine's `scripts/components.js` is create-foliwake's starter loader.

Accordion enhancement:

- `init` finds the items container and inserts before it `<button type="button" class="accordion-toggle-all">Expand all</button>`.
- Clicking the button sets `open` on every `details` in that root. Clicking again clears it.
- The label switches between "Expand all" and "Collapse all", using `toggle` events to track state.
- If the root has no `data-field="items"` container, or that container has no `data-item` children, `init` throws.
- Without JavaScript, the native `details`/`summary` elements still work.

Hero has no JS. Its CSS selects `.hero` and `.hero > [data-field="…"]`.

Lesson enhancement (`components/lesson/lesson.js`):

- `init` reads the steps (`:scope > [data-field="steps"] > [data-item]`), each step's `title` and optional `question`, and each question's `fieldset`, options, `data-correct` and explanation. Missing pieces → `init` throws before changing anything; all content stays visible.
- It builds a step counter (`<p class="lesson-progress">Шаг N из M</p>`, not a live region: the focused step title is read out) before the list, a `<nav class="lesson-nav" aria-label="Шаги урока">` with «Назад» / «Далее» buttons after it, and per question, after the explanation, a focusable `role="status"` feedback region followed by a «Проверить» submit button and a hidden «Попробовать ещё раз» button. Then it attaches everything, hides the explanation `<details>`, adds the class `lesson-enhanced` to the root and only then sets `hidden` on every step but the first.
- Previous/next show one step; the new step's title receives focus. «Проверить» stays disabled until an option is chosen; checking disables the radios, marks the correct option (✓, «Верный ответ») and a wrong choice (×, «Ошибка»), and writes «Верно» or «Разберёмся», the chosen option's feedback (if any) and the shared feedback into the status region — as text, never as HTML — and moves focus to that region (the retry button is the next tab stop). Retry clears the attempt and focuses the first option. Steps are hidden, not removed, so an attempt survives navigation; a reload resets it.
- A second `init` on the same root does nothing. Two lesson roots share nothing: every query starts at the root, and radio groups are per question form.
- Without JavaScript, or when the module fails, every step is shown in order and each question's answer and explanations are in its native `<details>`.

### 8.3 Loader: `scripts/components.js`

Included by the page shell as `<script type="module" src="…/scripts/components.js">`. It runs once per document; module evaluation is singular per URL, and it is guarded as well.

1. `codeBase = new URL('../', import.meta.url)`. The descriptor URL is `new URL('components/components.json', codeBase)`. Component URLs are ``new URL(`components/${name}/${name}.css`, codeBase)`` and the same with `.js`. The URLs never come from `location`, a "latest" alias or a global variable.
2. Collect `document.querySelectorAll('[data-component]')` in document order. Skip any root that already has a `data-component-status` attribute or is in the loader's `WeakSet`. This guarantees at most **one initialization per root**, even if the loader is included twice.
3. Set every collected root to `data-component-status="loading"`.
4. Fetch the descriptor once. If it fails, or its `htmlContract` differs from `document.documentElement.dataset.htmlContract`, mark every root `error` (`LOADER_DESCRIPTOR_FAILED` / `LOADER_CONTRACT_MISMATCH`), and do not initialize any component. Content is untouched.
5. For each **distinct** name (per-page deduplication through a `Map<name, Promise>`):
   - If the name is not in the descriptor: `LOADER_UNKNOWN_COMPONENT`, no requests, and its roots are marked `error`.
   - If `css`: when the loader starts, it records the outcome of every `<link rel="stylesheet" data-component-css="<name>">` the shell linked (§11 item 6). These links come before the loader's module script, so the browser has finished them by then; their `load`/`error` events have already fired, and Chrome gives a failed link an empty sheet, so neither the events nor `sheet` can tell. The outcome comes from the link's resource timing entry: `responseStatus` 2xx is loaded; 4xx/5xx is `LOADER_CSS_FAILED`. When there is no usable entry (still loading, timings cleared or the buffer full, a browser without `responseStatus`) or the status is 0 (a network error and a hidden cross-origin status look the same, also after a same-origin URL redirects elsewhere), the outcome is unknown and the loader does not guess: it adds a link of its own for that component and tracks it as below (one more request). When there is no shell link, the loader creates one and attaches `load`/`error` listeners **before** setting its URL and appending it to `<head>`. A `load` event resolves the shared CSS promise; an `error` event rejects it with `LOADER_CSS_FAILED`. All roots with this name share that same promise. Component modules MUST NOT insert component stylesheet links.
   - If `js`: call `import(url)` once → `LOADER_JS_FAILED` if it rejects; `LOADER_BLOCK_NAME_MISMATCH` when its default export names another block (§8.2).
6. For each root, independently, once its name's JS module is available (CSS is not awaited): call `init(root, host, meta)` (§8.2; older loaders call `init(root, host)` or `init(root)`). Every root is processed under `Promise.allSettled`, so one failing root or component never stops the others. The loader does not await CSS before `init`.
7. Status per root: `ready` when every declared asset for the name loaded **and** `init` resolved (or there is no JS). Otherwise `error`. If CSS fails, JS still runs, but the status is `error`.
8. Every failure logs `console.error('[components]', code, name, root, error)`. When `<html data-env>` is `local` or `preview`, the loader also inserts, **immediately before** the root, `<p class="component-error" role="alert" data-component-error="<name>">Component "<name>" failed (<code>). See the browser console.</p>`, with an inline outline so it stays visible without component CSS. When `data-env` is `live`, failures are reported in the console only.
9. Components added to the DOM after the initial scan are not supported in version 1. The loader exports nothing that is part of this contract.

### 8.4 Expected requests (local, cold cache)

| Page | Requests after the HTML |
|---|---|
| F01 home (hero) | `styles/styles.css`, `scripts/components.js`, `components/components.json`, `components/hero/hero.css`, one variant `media/images/road.jpg?w=<width>` chosen by the browser from `srcset` — **no `hero.js`** |
| F02 questions | `styles/styles.css`, `scripts/components.js`, `components/components.json`, `components/accordion/accordion.css`, `components/accordion/accordion.js` |
| F11 (hero + 2 accordions) | Same as F02 plus `components/hero/hero.css`; **no image request** (this fixture has no image); `accordion.js` and `accordion.css` are requested **once**; `init` is called twice, once per root |

The descriptor fetch adds one round trip before component CSS. Version 1 accepts this cost and leaves component CSS loading entirely to the loader (section 11, item 6). Shell pre-insertion or descriptor inlining would require a later contract change with explicit load/error tracking.

### 8.5 Failure fallback

| Failure | Visible result |
|---|---|
| JavaScript disabled | All text, links, images and native accordion behavior work. No status attributes, no toggle-all button |
| `accordion.js` 404 or syntax error | Both accordions are marked `error` and keep native `details` behavior. The hero is `ready`. Dev notice before each accordion |
| `init` throws on the first accordion | First is `error`, second is `ready` |
| `hero.css` fails | Hero content is visible but unstyled; `error`; the accordion is unaffected |
| `accordion.css` is delayed, then loads or fails (F11) | Both accordion roots remain `loading` after successful `init` while CSS is pending; one shared CSS request; both become `ready` on load or `error` on failure; native content remains usable |
| Descriptor missing | All roots `error`, content intact, global CSS still applies |

## 9. Local development server

`editor/` holds generic authoring-tool data (palettes and editor metadata), served like other code files.
The engine does not interpret it or automatically load it in pages.

Checked by the `page check` command.

- **Binding:** `127.0.0.1` by default, port `3000` (configurable). If the port is busy, the server fails with a message; it does not pick a random port. Non-loopback binding is **not offered** by the local server; use the protected preview listener instead.
- **Reads current files on every request:** the working-directory Markdown, images, JS and CSS, including uncommitted changes. There is no Git operation, cloud credential, object storage, publish step, release directory or HMR. A manual browser refresh shows the change (with `--watch`, the page reloads by itself; see below). Without `--watch` each page request builds the site. With `--watch` the built site is kept in memory: every request first compares the names, sizes and times of the files the site was built from (content, code roots, `site.yaml`, collection tables, drafts of pictures), without waiting for the watchers, and builds again only when one changed. Requests that come together share one build.
- **Response headers:** every response sends `Cache-Control: no-store`.
- **`--watch` (optional auto-reload):** only with `foliwake dev --watch`, the server watches the local `components/`, `scripts/`, `styles/`, `templates/`, `editor/` (served types, no dotfiles) and the local Markdown content (code: Chokidar — stat polling on macOS, native events elsewhere, polling every 1000 ms; precedence: `--watch-polling` / `--no-watch-polling`, then `FOLIWAKE_WATCH_POLLING=1|0`, then `CHOKIDAR_USEPOLLING`, then the platform default; the decision is logged at start and Chokidar never sees `CHOKIDAR_USEPOLLING`/`CHOKIDAR_INTERVAL` itself, so a higher setting always wins; content: fs.watch plus local rescans; never the store, preview or live; a change is a change of file content, so a touch reloads nothing), adds `<script src="/_dev/reload.js" data-generation="<n>" data-server="<id>" defer></script>` before `</head>` of every HTML response it produces (pages, diagnostics pages, 404 pages) and sends one debounced `reload` event per burst of changes on `/_dev/events` (Server-Sent Events, GET only, same origin, no CORS headers). The browser does a full reload (no HMR). Every flushed burst increments a **change generation** (0 at server start). Each `reload` event carries the new generation, and each page carries the generation it was rendered at (`data-generation`) and the id of the server that rendered it (`data-server`). Each event stream starts with `hello`, which carries the server id, the current generation and the current problems (descriptor errors, module syntax errors, content errors; project-relative files only). A client reloads when `hello` shows a different server id (a restarted server) or a different generation than its page. Changes made while the stream was disconnected, or between rendering the page and connecting, therefore still reload the page once it reconnects. The client shows the problems in an overlay together with browser-side load and runtime errors. Closing the server sends `bye` and ends every stream. Without `--watch` neither path exists and pages are unchanged; published and preview HTML never contain the client.

| Request | Response |
|---|---|
| A file name that is no page's, for example `/favicon.ico` | 404 without looking at the pages (`.html` and `.md` are looked up as a non-normalized page path) |
| A page path, for example `/` or `/questions` | Rescan the page index, render that file, wrap it in the local shell (below) → 200. If the page or its index entry has errors → 500 diagnostics page |
| A non-normalized form of an existing path, such as `/questions/` | 308 redirect to the normalized path |
| `/media/<path>` | File under the content root, using the rules of 5.2 (allowed extensions, inside the root, no dotfiles) |
| `/components/**`, `/scripts/**`, `/styles/**`, `/references/**`, `/editor/**` | Working-directory file with extension `.js` (`text/javascript`), `.css` (`text/css`) or `.json` (`application/json`), or a font or image file — `.woff2`, `.woff`, `.ttf`, `.otf`, `.svg`, `.png`, `.jpg`/`.jpeg`, `.webp`, `.avif`, `.gif` (their `font/*` / `image/*` types; an `.svg` with `Content-Security-Policy: … sandbox`) — and no dotfiles |
| `/media/.asset/<sha256>.<ext>` | A file of the media catalog that a page links ([media-catalog.md](media-catalog.md) §6.2) |
| `/_dev/diagnostics` | HTML list of all current diagnostics in the content root, including those for other files |
| `/_dev/events`, `/_dev/reload.js`, `/_dev/reload-worker.js` | Only with `--watch`: the reload event stream (GET only, otherwise 405), its client script, and the shared worker that holds one stream for all tabs of a browser, which opens at most six connections to an origin (a page without shared workers holds a stream of its own, with that limit); the page names the worker with a version of its content (`?v=`), so it never talks to one of another version; 404 without `--watch` |
| Anything else, `..`, encoded `/` or `\`, NUL, paths escaping a root | 404 |

**Remote content mode (`foliwake dev --remote [preview|live]`).** The same listener rules (loopback bind, GET/HEAD only), plus: `Host` must be a loopback name with the listening port (421 otherwise), and a request whose `Origin` is not the listener's own origin gets 403. Content comes from one deployed Foliwake origin (preview by default, live only when named; never a fallback), configured by a secret-free `foliwake.remote.json` in the working directory (`version: 2`, `site`, `preview`/`live` each `{url, auth?: {type: "basic", username, passwordEnv}}`, optional `app` for embedding apps; a key that looks like a secret is refused; version 1 is no longer read (2026-11-10, schema `@foliwake/server/schemas/remote-2.schema.json`)), `--remote-config <file>`, `FOLIWAKE_REMOTE=<file>`, or `--remote-url` (`--remote-auth-user` + `--remote-auth-env`). URLs must be https, except loopback hosts (http allowed); origin only. The password is read from the named environment variable at start (missing or empty: refused) and is never logged, written or sent to the browser; messages are redacted.

| Request (remote mode) | Response |
|---|---|
| `/components/components.json` | The local descriptor, below (`no-store`) |
| `/components/**`, `/scripts/**`, `/styles/**`, `/references/**`, `/editor/**` | Local working-directory file, as above (`no-store`) |
| `/templates/<name>/…/<code file>` | A local template asset, below (`no-store`); never forwarded |
| `/media/<64 lowercase hex>.(jpg\|jpeg\|png\|gif\|webp\|avif\|svg)` | Fetched from the remote origin; `Cache-Control: private, max-age=300`; an SVG with the policy of SVG code files |
| `/media/<64 lowercase hex>.(geojson\|mp3\|csv\|json\|txt\|fwix\|zip\|fwdl)`, also under an asset prefix | The file of the remote origin as it comes, below; any other `/media` path is 404 locally |
| `/code/**` | 404: deployed code is never loaded in local development |
| `/_dev/diagnostics`, `/_dev/events`, `/_dev/reload.js`, `/_dev/reload-worker.js` | Local (target, descriptor diagnostics; `--watch` endpoints as above) |
| Anything else (path and query preserved) | The remote page in the local shell, below (`no-store`) |

Every other path, query kept, is fetched as `GET <origin><path>?<query>`. The document is parsed with parse5 and only
the children of `<main>`, `<title>`, `<meta name="description">`, `<html lang>`, `<html data-html-contract>` and
`<html data-template>` are kept, wrapped in the local shell. Unsafe paths (`..`, encoded `/` or `\`, NUL, `//`, dot
segments) are 404 locally.

The local descriptor is read as a code release reads it: `components/components.json` when the site has one,
otherwise the descriptor the engine generates from the block folders and `site.yaml` `blocks`. A path of the shape
`templates/<name>/…/<file>` with a code-file extension (`.css`, `.js`, `.json`, fonts, images) is the working-directory
file of a template the local site code declares, as in local mode; without such a template it is a local 404. Other
`/templates/…` paths are page paths. Paths are compared decoded.

A file that is no image (2026-12-28) is passed on in a stream, whatever its size, `GET` as `GET` and `HEAD` as `HEAD`.
One range in any of its forms, an `If-Range` and an `If-None-Match` that are a SHA-256 ETag go to the remote origin,
with `Accept-Encoding: identity`; several ranges, a range with another `If-Range` and one of a `HEAD` are left out, so the
whole file is asked for. A `200`, `206`, `304` or `416` is compared with the request before anything is passed on:

- the span of a `206` is the one that was asked for, of a size that has it, and its length fits; a `416` names a size that
  the range lies beyond; a `304` answers an `If-None-Match`; no other answer has a `Content-Range`;
- a length is a number, and an ETag that is a SHA-256 is that of the address, in the answer and, for a `206` or `304`, in
  the request;
- a file that is sent in parts only (releases-delivery.md §8.6.8) is not passed on whole or by a range that this rule
  refuses, and an indexed file not without its size;
- the content type is that of the extension.

Any other answer is a `502` with the reason, also in the terminal. What fits comes back with `Content-Length`,
`Content-Range`, `Accept-Ranges`, the `ETag`, `nosniff` and `Cache-Control: private, max-age=300` (`no-store` for a `416`,
and where the remote answer has it). The content type, `Content-Disposition` and the policy of a file that is only
downloaded (media-catalog.md §8.1) are those of the engine that runs `dev`. The `403` for a large indexed file that is
sent in parts only comes back as it is; every other status as for an image. No wait for the remote origin may take longer
than 15 seconds, the whole file may. One that breaks off, or has another length than it said, ends the local answer before
its end, and the terminal says so.

Remote requests use `redirect: manual`, a fixed header set (`Accept`, a validated `Accept-Language`, `User-Agent:
foliwake-dev`, `Cache-Control: no-cache` for pages, the configured `Authorization`) and no browser headers or cookies.
Only `X-Preview-Release` and `X-Code-Release` (validated) are passed back; `Set-Cookie`, `WWW-Authenticate` and every
other header are dropped. A same-origin redirect becomes a local `302` to the same path; a cross-origin redirect is
refused with an error page and never followed. 401/403 name the environment variable (never its value); 404 is shown in
the local shell with a banner; 409 shows the origin's explanation; network errors, timeouts and 5xx are "preview|live
unavailable". The page's `data-html-contract` must equal the engine's and the local descriptor's `htmlContract`, and
every `data-component` in `<main>` must be declared locally with its assets present. When the page names a template
(`data-template`), the local shell applies the local template of that name as preview and live do (§13: the attribute,
the template stylesheet between the shell and component stylesheets, the template script after the shell's); a template
the local site code does not have is reported as `TEMPLATE_UNKNOWN` and the page is shown without one. Each of these
problems is listed in a banner (and with `--watch` the overlay, via `<script type="application/json"
data-foliwake-dev-problems>`) above the content. Remote mode reads the local site code (block folders, templates,
`site.yaml`) on every request, and never reads the site configuration, content folders, the state database, the store or
plugins, and never polls the remote site. Remote mode keeps reading full pages, not `<page>.plain.html` bodies: it also
needs the page's head metadata (`<title>`, description, `lang`, `data-html-contract`), which a body does not carry.

The diagnostics page is HTML with every message escaped. It lists the same fields as 7.1, and the server prints the same diagnostics in terminal form. Diagnostics for other files (for example a duplicate ID between two other pages) do not block an unrelated valid page; they are printed and listed at `/_dev/diagnostics`.

Local shell for F01:

~~~html
<!doctype html>
<html lang="en" data-env="local" data-html-contract="1">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Welcome</title>
  <link rel="stylesheet" href="/styles/styles.css">
  <link rel="stylesheet" href="/components/hero/hero.css" data-component-css="hero">
  <script type="module" src="/scripts/components.js"></script>
</head>
<body>
  <main>
    <!-- body HTML from 4.4, inserted unchanged -->
  </main>
</body>
</html>
~~~

`lang` is the page's front matter `lang` when set (§2.2); otherwise it comes from configuration (default `en`). `<meta name="description">` is emitted only when `description` is set. The component stylesheet links follow §11 item 6; the local server reads `components/components.json` from the working directory on each page request. Locally the code base is `/`, so `import.meta.url` is `http://127.0.0.1:3000/scripts/components.js`.

A `page check` command validates all pages and the descriptor, prints the terminal format and exits non-zero when there are errors.

## 10. Fixture matrix (document examples)

The line numbers below refer to the shown file. Fixtures F03 onward start from F01 or F02 and change only what is shown. Unless stated otherwise, lines 1–10 of the hero variants and lines 1–8 of the accordion variants match F01 and F02.

| ID | Case | Expected |
|---|---|---|
| F01 | Valid hero page | HTML and metadata in 4.4. No diagnostics |
| F02 | Valid accordion page | HTML in 4.4 |
| F03 | Reordered fields | Byte-identical body to F01 |
| F04 | Duplicate key | `YAML_DUPLICATE_KEY` |
| F05 | Unknown field (typo) | `COMPONENT_FIELD_UNKNOWN` + `COMPONENT_FIELD_MISSING` |
| F06 | Missing required field | `COMPONENT_FIELD_MISSING` |
| F07 | Wrong types | `COMPONENT_FIELD_TYPE` ×2 |
| F08 | Duplicate ID | `CONTENT_ID_DUPLICATE` in both files |
| F09 | Duplicate path | `CONTENT_PATH_DUPLICATE` in both files |
| F10 | Invalid image paths | Image codes per row |
| F11 | Hero + two accordions | Three roots, shared assets once |
| F12 | Ordinary code fences | `pre/code`, no component |
| F13 | Malicious author text | Escaped text or errors per row |
| F14 | Empty / malformed files | Front matter codes per row |

**F03** — `content/index.md` from line 11:

~~~~markdown
```component
image:
  alt: A road through the countryside
  src: ./images/road.jpg
description: Short lessons and clear explanations.
title: Learn at your own pace
name: hero
```
~~~~

**F04** — `content/questions.md` lines 9–14:

~~~~markdown
```component
name: accordion
items:
  - title: Can I study offline?
    title: Can I work offline?
    answer: The first version runs locally on your computer.
~~~~

→ `content/questions.md:13:5 error YAML_DUPLICATE_KEY accordion items[0].title: Duplicate key "title".` Fix: "Keep one `title` in this item."

**F05** — line 12 is `  - titel: Can I study offline?`. Two diagnostics:

- `12:5 COMPONENT_FIELD_UNKNOWN items[0].titel`, with "Did you mean "title"?" (the example in 7.1).
- `12:5 COMPONENT_FIELD_MISSING items[0].title`: "Accordion item is missing required field "title"." Fix: "Add `title: <question text>`."

**F06** — the hero without line 13 (`title`). The fence then holds `name`, `description` and `image`, with `name: hero` at line 12. → `content/index.md:12:1 error COMPONENT_FIELD_MISSING hero title`. Fix: "Add `title: <heading text>`."

**F07** — two separate files:

- Hero with line 13 `title: 2024` → `13:8 COMPONENT_FIELD_TYPE hero title: Expected a string, found a number.` Fix: "Quote it: `title: \"2024\"`."
- Accordion with line 11 `items: Can I study offline?` → `11:8 COMPONENT_FIELD_TYPE accordion items: Expected a list of items, found a string.` Fix: start each item with `- title:` on its own line. No nested missing-field diagnostics are reported for it.

**F08** — `content/about.md` contains `id: home` on line 2, `path: /about` and `title: About`:

- `content/about.md:2:5 error CONTENT_ID_DUPLICATE: Page ID "home" is also used by content/index.md.`
- `content/index.md:2:5 error CONTENT_ID_DUPLICATE: Page ID "home" is also used by content/about.md.`
- Fix for both: "Give each page a unique `id`. Do not change the ID of an already published page."

**F09** — `content/faq.md` contains `id: faq` and `path: /questions` on line 3 → `content/faq.md:3:7` and `content/questions.md:3:7` `CONTENT_PATH_DUPLICATE`.

**F10** — hero `image.src` values in `content/index.md`. The same rules apply to Markdown `![alt](…)`. Position = the `src` value.

| `src` | Code |
|---|---|
| `images/road.jpg` (no `./`) | Valid → `/media/images/road.jpg` |
| `/images/road.jpg` | `CONTENT_IMAGE_PATH` ("use a path relative to this file, e.g. `./images/road.jpg`") |
| `https://example.com/road.jpg` | `CONTENT_IMAGE_PATH` (remote images not supported) |
| `./images/road.jpg?w=200` | `CONTENT_IMAGE_PATH` |
| `../../secrets/key.jpg` | `CONTENT_IMAGE_OUTSIDE_ROOT` |
| `./images/link.jpg` (a symlink to a file outside `content/`) | `CONTENT_IMAGE_OUTSIDE_ROOT` |
| `./images/missing.jpg`, `./images/` (a directory), `./images/Road.JPG` (the file on disk is `road.jpg`) | `CONTENT_IMAGE_NOT_FOUND` |
| `./images/road.svg` | `CONTENT_IMAGE_TYPE` |
| `data:image/png;base64,…` | `CONTENT_IMAGE_PATH` |
| `src: 7` | `COMPONENT_FIELD_TYPE` |

**F11** — `content/help.md`:

~~~~markdown
---
id: help
path: /help
title: Help
---

# Help

```component
name: hero
title: We are here to help
```

## Studying

```component
name: accordion
title: Studying
items:
  - title: Can I study offline?
    answer: Yes.
```

Prose between components stays prose.

```component
name: accordion
items:
  - title: Who can see drafts?
    answer: Only you, on your computer.
```
~~~~

Expected body:

- `<h1>Help</h1>`
- The hero section with only `<h2 data-field="title">`. There is no description or image element.
- `<h2>Studying</h2>`
- The first accordion section, with `<h2 data-field="title">Studying</h2>` before `<div data-field="items">` and its one `<details data-item>`.
- `<p>Prose between components stays prose.</p>`
- The second accordion section, with no title element.

Metadata `components`: `["hero","accordion"]`. Browser: two independent toggle-all buttons, one per accordion; each toggles only its own items. `accordion.js` is requested once.

The heading sequence h1, h2 (hero), h2, h2 is valid.

**F12** — ordinary code:

| Source | Output |
|---|---|
| `` ```yaml `` containing `name: hero` | `<pre><code class="language-yaml">name: hero\n</code></pre>`. No component, no diagnostic |
| `` ``` `` with no info string, containing `name: hero` | `<pre><code>name: hero\n</code></pre>` |
| 4-space indented `name: hero` | `<pre><code>name: hero\n</code></pre>` |
| `` ```Component `` | Code with `class="language-Component"`, plus a `COMPONENT_FENCE_CASE` warning |
| `` ```component hero `` | `COMPONENT_FENCE_INFO` error |
| `` ```component `` inside `- list item` | `COMPONENT_FENCE_NESTED` error |
| `~~~component` with valid hero YAML | Component (same as F01) |

**F13** — malicious author text:

| Source | Expected |
|---|---|
| Hero `title: "<script>alert(1)</script>"` | `<h2 data-field="title">` whose text content is exactly `<script>alert(1)</script>`. Serialized as escaped text; no element is created |
| Hero `alt: '" onerror="alert(1)'` | One `alt` attribute whose value is that literal string. No `onerror` attribute exists in the DOM |
| Accordion `answer: "**not bold** [x](javascript:alert(1))"` | Literal text in `<p data-field="answer">`. No link is created, because component strings are plain text |
| Markdown `<img src=x onerror=alert(1)>` or `<div>hi</div>` | `CONTENT_RAW_HTML` error at the HTML node |
| Markdown `[click](javascript:alert(1))`, `[c](JaVaScRiPt:x)`, `[c](java&#x09;script:x)` | `CONTENT_URL_SCHEME` error |
| Markdown `[c](//evil.example/x)` | `CONTENT_URL_SCHEME` error |
| Markdown `[a <https://e.com> b](/y)`, `[a *<https://e.com>* b](/y)` | `CONTENT_LINK_NESTED` error at the inner `<`; no body |
| Markdown `&lt;b&gt;hi&lt;/b&gt;` | `<p>` with the text `<b>hi</b>`, escaped |
| Component `title: !!js/function "x"` or `title: !custom x` | `YAML_UNSUPPORTED` at the tag |
| Component `a: &x [..]` followed by `*x` aliases | `YAML_UNSUPPORTED` at the first anchor. Nothing is expanded |
| Front matter `title: "</title><script>x</script>"` | Shell `<title>` contains the escaped literal text |
| `name: "hero\" onload=\"x"` | `COMPONENT_NAME_UNKNOWN`. Names are never interpolated before they are checked against the schema list |

**F14** — empty and malformed files (`content/x.md`):

| File content | Diagnostic |
|---|---|
| empty | `1:1 CONTENT_EMPTY_FILE` |
| `# Hello` only | `1:1 CONTENT_FRONT_MATTER_MISSING` |
| `---` / `id: x` / then body, no closing `---` | `1:1 CONTENT_FRONT_MATTER_MISSING` |
| `title: [unclosed` inside front matter | `YAML_SYNTAX` at the parser position |
| `- a` as the front matter | `CONTENT_FRONT_MATTER_NOT_MAPPING` |
| `slug: x` added | none: a page field (`entry.metadata.fields.slug`); before 2026-11-14 `CONTENT_FRONT_MATTER_FIELD_UNKNOWN` |
| `Slug: x` added | `CONTENT_FRONT_MATTER_FIELD_UNKNOWN` |
| No `title` | `CONTENT_FRONT_MATTER_FIELD_MISSING` at 2:1 |
| `id: Home` | `CONTENT_ID_INVALID`, fix "`id: home`" |
| `id: 42` | `CONTENT_FRONT_MATTER_FIELD_TYPE` |
| `path: /Questions/` | `CONTENT_PATH_INVALID`, fix "`path: /questions`" |
| `path: /media/logo` | `CONTENT_PATH_RESERVED` |
| Front matter only, no body | `CONTENT_H1_COUNT` |
| Two `#` headings | `CONTENT_H1_COUNT` at the second |
| `# A` followed by `### B` | `CONTENT_HEADING_SKIP` warning; the page renders |

## 11. Interface to releases-delivery.md

These are the exact assumptions this contract makes. The coordinator should reconcile each one with Worker B.

1. **Code release layout:** a code release is a directory whose root contains `scripts/components.js`, `styles/styles.css` and `components/components.json`, plus `components/<name>/<name>.{css,js}` for every asset the descriptor declares. Files are copied as they are, with relative layout intact and no bundling.
2. **Code base exposure:** the page shell references `<codeBase>styles/styles.css` and `<script type="module" src="<codeBase>scripts/components.js">`, where `<codeBase>` is the immutable code-release URL prefix ending in `/`. The loader derives everything from `import.meta.url`. No global variable or meta tag is needed. Locally, `<codeBase>` is `/`.
3. **Root attributes:** the shell sets `<html lang data-env="local|preview|live" data-html-contract="1">`. `lang` precedence: the page's front matter `lang` (entry `metadata.lang`), else the shell/config default. The local server shell sets `data-env="local"`; the origin sets `preview` or `live`. The loader uses `data-html-contract` for its compatibility check and `data-env` for visible error notices.
4. **Body insertion:** the shell inserts the stored body HTML unchanged inside `<main>`. It emits `<title>` from `metadata.title` and `<meta name="description">` from `metadata.description`, escaped. **Body representation (plain HTML URLs, releases-delivery.md §3.4.4):** the origin also answers `<page path>.plain.html` with exactly these stored body bytes, without the shell (the page adds a newline before and after them inside `<main>`). Its structure is the markup of this contract — sections, block roots `data-component`, fields `data-field`, items `data-item` — not a JSON content API; media and links stay path-absolute as stored. It carries no title, description or other page metadata.
5. **Compatibility:** `components.json.htmlContract` equals the code release's declared HTML contract version. The origin refuses incompatible content/code pairs before serving. The loader check is defense in depth only. **Lesson-component amendment:** an equal version is not enough for a component that did not exist when the code release was made. A **live publish** rejects a selected page whose `metadata.components` names a component the live code release's descriptor does not declare (`INCOMPATIBLE_HTML_CONTRACT`, the code used for the same rule in promotion), before any upload; a rebase repeats the check before any release record or reference is written (blobs uploaded by the first attempt stay as orphans). **Preview** saving is not checked against live code, because preview code is chosen per branch: a component may exist only in a branch's code. The preview origin refuses an incompatible pair with a protected 409 — on a branch host and, before the default branch is bootstrapped, on the plain preview host for the page being served.
6. **Component CSS in the shell:** after its own stylesheets and before its module scripts, the shell links `<codeBase>components/<name>/<name>.css` with `data-component-css="<name>"` for each name in the page's `metadata.components` that the code's descriptor declares with `"css": true` (sorted, without duplicates, escaped). An undeclared component or `"css": false` gives no link. The stylesheets then apply at first paint instead of after the loader's module → descriptor → CSS round trips. A loader that includes this change (the engine's `scripts/components.js` from 2026-11-01 on) reuses these links and still tracks their load/error outcome (§8.3). This rule applies to local, live and preview shells; the origin computes it when it composes the page, so pages of existing code releases get the links without republishing. Those releases keep their own immutable, older loader, which adds a second link per component (one more request, the same stylesheet) until a code release with the new loader is promoted. A descriptor the origin cannot read or parse gives no links; the page is served and the loader reports the problem.
7. **Content output:** content generation outputs `{htmlContract, id, path, title, description, lang, source, components, media[], body, diagnostics}` (4.4); only pages without errors produce a body. The generator's `source` is the content-root-relative file path; the published content-release entry records `source_digest` (digest of the pinned snapshot) instead, per releases-delivery.md §3.1. The body contains no code-release URL, script, stylesheet or environment marker.
8. **Media mapping:** generation takes an injected `mediaUrl(contentRootRelativePath)`. Local mode uses `/media/<path>`. The publication mapping, which produces immutable media URLs, is defined by releases-delivery.md. The content hash covers the mapped body.
9. **Reserved URL prefixes (final):** `/media`, `/components`, `/scripts`, `/styles`, `/_dev`, `/code`, `/_preview`, `/references` and `/editor`. Section 2.3 rejects page paths that collide with them.
10. **Local MIME types and caching:** `.js` is served as `text/javascript`, `.css` as `text/css` and `.json` as `application/json`; the fonts and images listed in §9 with their `font/*` and `image/*` types (one list for local serving, code release capture and the origin: `src/shared/code-files.ts`), and an `.svg` with `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox`, so that one opened on its own runs no script. Local responses use `no-store`. Preview and live cache headers are B's.
11. **JS-only release:** changing `components.json` or any component file never requires reparsing Markdown, as long as the HTML contract version is unchanged. Adding a **new component schema** is a generator change, not a JS/CSS-only release.

## 12. Open questions (with suggested answers)

1. **Hero title level.** Should the hero title be the page `h1` when the hero comes first? *Suggest: no for version 1.* A fixed `h2` keeps the heading rules simple, and the author writes the `#` heading. Revisit with real pages.
2. **GFM tables.** Authors may expect them. *Suggest:* add `remark-gfm` only if content needs it. Until then, a pipe table renders as a paragraph.
3. **Schema location.** Schemas sit in the generator now. *Suggest:* move them to `components/<name>/<name>.schema.json` only when a third component appears, and treat a schema change as an HTML-contract or generator change.
4. **Descriptor round trip.** *Resolved for CSS:* the shell links the stylesheets of the components a page uses (§11 item 6), and the loader keeps tracking their load/error outcome (§8.3). The module and the descriptor are still fetched by the loader; descriptor inlining is not planned.
5. **SVG images.** *Suggest:* keep them excluded until media is served with a restrictive CSP or `Content-Disposition`. Decide before media serving is finalised.
6. **Internal links to `.md` files** (`[x](./questions.md)`). *Suggest:* defer; authors write URL paths. The `CONTENT_LINK_UNKNOWN_PATH` warning catches typos.
7. **Visible errors in preview.** *Resolved:* shown in `preview` as well as `local`; the coordinator confirmed that `data-env` is available (section 11, item 3).

## 13. Page templates (amendment, 2026-11-06, still HTML contract version 1)

A page names its template, and only the page does (2026-11-15): its front matter `template`, or `metadata.template` of the path mapping rule that matched its file (content-source-plugins.md §5.1; the front matter wins). The template decides which CSS and JS the page gets, which site blocks it may use and, optionally, where it may be used. The engine knows nothing about what a template means; the name is the site's. A page that names no template is an ordinary page on any path.

Site code:

~~~text
templates/lesson/lesson.json   definition, required
templates/lesson/lesson.css    optional
templates/lesson/lesson.js     optional
~~~

~~~json
{ "label": "Lesson", "paths": ["/lessons/**"], "blocks": ["scene", "note"] }
~~~

- A template name matches `^[a-z][a-z0-9-]*$`; the folder, its files and the name agree. A captured file directly under `templates/`, or a folder without `<name>.json`, is invalid. Other files in the folder (a module the script imports, a font) are ordinary code files.
- `label`: required, non-empty, for people.
- `paths`: optional guard, non-empty when present, each checked by the `query.yaml` glob validator. `/lessons/**` also matches `/lessons`. A page that names the template on another path is `TEMPLATE_PATH`; left out, the template may be used on any path. `paths` never gives a page a template and never requires one.
- `blocks`: optional list of site blocks the page may use. Absent means all, an empty list means none. Every name must be defined in the same code. Built-in components are not limited by it.
- Unknown keys and wrong types are refused. Anything invalid is `TEMPLATE_DEFINITION_INVALID`.

Page rules, checked at compile time (`page check`, `dev`, preview, publication) with original positions:

| Code | When | Position |
|---|---|---|
| `TEMPLATE_UNKNOWN` | the code has no such template | the `template` value |
| `TEMPLATE_PATH` | the template has `paths` and the page path matches none of them | the `template` value (1:1 when the rule gave it) |
| `TEMPLATE_BLOCK` | a site block outside the template's `blocks` | the block's opening marker |

Several templates may cover a path; none is ever chosen for the page. Until 2026-11-15 a page without `template` on a path some template's `paths` matched was `TEMPLATE_MISSING`; that rule is gone, with no exception: a source that cannot write front matter (Google Docs, Drupal) names the template through `metadata.template` of a path mapping rule. A source scan (sync, drafts) has no code to check against and applies no template rule, so these appear when the page is previewed or published. Markdown connectors pass the key through.

Full page responses get `data-template` on `<html>`, the template stylesheet after the shell stylesheets and before the
component stylesheets, marked `data-template-css`, and the template script after the shell's module scripts. The script
is an ordinary module with no `init`. A page with no template has none of this. `.plain.html` and `.md` responses do not
change. Releases, promotion and delivery: releases-delivery.md §3.2 and §7. `foliwake dev --remote` applies the local
template that the remote page names (§9 remote content mode).

Templates are additive within HTML contract 1: a contract 1 release can hold pages with templates. The number says nothing about them; the rules above and in releases-delivery.md do the enforcing.
