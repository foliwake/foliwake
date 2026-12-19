# Blocks: definition, code, styles and examples

Sources of truth in the engine repository: `docs/contracts/content-components.md` (§4.7 site blocks, §8 the loader
and the module contract), `website/guide/write-a-block.md`, `website/guide/block-examples.md`,
`website/guide/frontend-components.md`, `site-kit/block-kit.js`, and the JSON Schema that
`foliwake blocks schema` writes. The SDK site has the long guide: <https://sdk.foliwake.org/blocks/write-a-block.html>.

## Contents

- [A block's folder](#a-blocks-folder)
- [The definition](#the-definition)
- [The HTML the engine renders](#the-html-the-engine-renders)
- [Styles](#styles)
- [Behaviour with block-kit](#behaviour-with-block-kit)
- [Accessibility](#accessibility)
- [Blocks that reach outside their root](#blocks-that-reach-outside-their-root)
- [Examples](#examples)
- [Design rules](#design-rules)
- [Repeated items and free content (planned)](#repeated-items-and-free-content-planned)
- [Commands and self-checks](#commands-and-self-checks)

## A block's folder

```text
components/<name>/<name>.json         the definition (required): its fields in order
components/<name>/<name>.css          its styles (linked in the page <head> when the page uses the block)
components/<name>/<name>.js           optional behaviour: a module whose default export is init(root, host, meta)
components/<name>/<name>.example.md   examples, written as an author writes the block
```

`<name>` is lowercase letters, digits and `-`, starting with a letter, at most 32 characters, and the same in the
folder, the files, `data-component` and `defineBlock('<name>', …)`. A site may prefix its blocks (`cafe-hero`);
follow the site's convention. `section-metadata` is reserved.

When the site has no `components/components.json`, the engine generates it from the block folders: do not add one.
Blocks need no engine change and no build step: the files are what the browser loads.

## The definition

From a starter project, `components/note/note.json`:

```json
{
  "$schema": "../../.foliwake/schemas/block-1.schema.json",
  "label": { "en": "Note" },
  "fields": [
    { "name": "title", "type": "heading", "level": 3, "min": 0, "label": { "en": "Title" } },
    { "name": "text", "type": "text", "min": 1, "max": null, "label": { "en": "Text" } }
  ]
}
```

Top-level keys (only `fields` is required):

| Key | Meaning |
| --- | --- |
| `$schema` | The JSON Schema for editors; the engine ignores it. Keep it |
| `label` | The block's name for authors: language → text |
| `fields` | The fields in order (below), at least one |
| `variants` | Allowed words after the name, word → label; `""` is the bare `:::name`. Rendered as `data-variant` |
| `argument` | Instead of `variants`: `{ "name", "pattern" }`, a free word checked by a regular expression; `data-argument` |
| `ui` | Labels for the block's JavaScript: language → key → text, read with `ctx.t(key)` |
| `events` | Events the block's JavaScript sends: type → `{ "detail": { property: type } }` |
| `description`, `keywords`, `group`, `icon`, `view`, `presets`, `editors`, `index` | For authoring tools and build extensions; see the schema |

Field keys:

| Key | Types | Meaning |
| --- | --- | --- |
| `name` | all | `data-field` in the HTML; `[a-z][a-z0-9-]*`, unique in the block |
| `type` | all | `heading`, `text`, `list`, `choices`, `quote` or `image` |
| `level` | `heading` | 2, 3 or 4: which `#` level authors write (required) |
| `min` | all | Fewest occurrences, default 1; `0` makes the field optional |
| `max` | `heading`, `text`, `quote`, `image` | Most occurrences, default 1; `null` = any number |
| `minItems`, `maxItems` | `list`, `choices` | Item counts; defaults 1 (list) or 2 (choices), and no maximum |
| `ids` | `choices` | Answer IDs `{#a1}`: `required`, `optional` (all or none, the default) or `forbidden` |
| `correct` | `choices` | Rule per variant: `exactly-one`, `at-least-one` or `any` (default), e.g. `{ "": "at-least-one" }` |
| `itemQuote` | `choices` | Allows a quote under each answer; its `data-field` name |
| `label`, `help`, `placeholder`, `add_label`, `role`, `format` | all | For editors and authoring tools only |

The variants of a hero block, from the [café site][cafe] (`components/cafe-hero/cafe-hero.json`, labels shortened):

```json
{
  "label": { "en": "Hero" },
  "variants": { "": { "en": "Tall, for the home page" }, "small": { "en": "Low, for the other pages" } },
  "fields": [
    { "name": "photo", "type": "image" },
    { "name": "text", "type": "text", "min": 0 },
    { "name": "actions", "type": "list", "min": 0, "maxItems": 2 }
  ]
}
```

Rules the engine enforces:

- **No ambiguity.** Content must bind in one way only. Two neighbouring fields of the same kind where the first can
  repeat or be left out (a `text` with `max: null` followed by an optional `text`) is `BLOCKS_PACK_AMBIGUOUS`. Make
  one required, put a field of another kind between them, or merge them into one repeated field.
- **One bad definition stops all blocks.** Any invalid definition makes every page that uses any block fail with
  `BLOCKS_PACK_MISSING`. Fix the definition error, which `page check` reports first, before anything else.
- **Definitions are a contract with live pages.** Renaming a field, reordering fields, making a field required or
  narrowing counts can break pages already written. Check every page that uses the block (`grep -rl ':::<name>'`)
  and say what changes. Labels, `help` and other editor keys change no page.
- An older engine refuses keys it does not know: a site that adds new keys needs the engine that has them first.

## The HTML the engine renders

```html
<div data-component="note" class="note">
<h3 data-field="title">Remember</h3>
<div data-field="text">
<p>The title is optional.</p>
</div>
</div>
```

| Field | HTML |
| --- | --- |
| `heading` | `<h2|h3|h4 data-field="name">`, with `id` when the author wrote `{#id}` |
| `text` | `<p data-field="name">` |
| `list` | `<ul data-field="name"><li data-item>…` |
| `choices` | `<ul data-field="name" data-select="single|multiple"><li data-item data-option-id="a1" data-correct="true|false">…` |
| `quote` | `<blockquote data-field="name"><p>…` |
| `image` | `<figure data-field="name"><img src srcset sizes width height alt><figcaption>…` (caption only if written) |

- A field that may repeat (`max` other than 1) is wrapped once in `<div data-field="name">`; its occurrences inside
  have no `data-field`.
- An optional field the author left out is absent from the HTML.
- A variant adds `data-variant="small"` to the root, an argument `data-argument="…"`.
- On a `blocks-v3` page the block sits inside `<section data-section>`.

## Styles

The scaffold's convention, also used by the starter blocks:

```css
@layer blocks {
  [data-component="note"] {
    border-left: 4px solid var(--color-accent, #1d4ed8);

    & [data-field="title"] {
      margin: 0 0 0.5rem;
      font-size: 1.05rem;
    }

    & p:last-child { margin-bottom: 0; }
  }
}
```

- Every rule inside `@layer blocks` and under `[data-component="<name>"]`, so it styles only this block.
- Select by attributes (`[data-field="…"]`, `[data-item]`, `[data-variant="small"]`, `[data-section]`), never by
  position (`:first-child` of the root) or by tag alone: the HTML may grow new fields.
- Colours, sizes and fonts come from the site's CSS variables (`styles/styles.css` or a template stylesheet), with
  fallbacks. No inline styles from JavaScript when a class or attribute can do it.
- Style the page as it is without JavaScript first; style the enhanced state by an attribute the script sets
  (the starter quiz sets `data-quiz="ready|answered"`).

## Behaviour with block-kit

A block's JavaScript is optional. When it has some, use block-kit: the module `@foliwake/block-kit` (`defineBlock`,
`html`, `nothing`). The page maps the import to the kit of the code release; nothing is installed. The setup runs
once per block on the page and gets the fields by name and a context `ctx`.

```js
import { defineBlock, html } from '@foliwake/block-kit';

export default defineBlock('callout', ({ title = '' }, ctx) => {
  const hidden = ctx.state(false);
  ctx.effect(() => ctx.attrs(ctx.root, { 'data-collapsed': hidden.value }));
  ctx.render(() => html`<button type="button" aria-expanded=${!hidden.value} @click=${() => {
    hidden.value = !hidden.value;
    ctx.emit('toggle', { hidden: hidden.value, title });
  }}>${ctx.t(hidden.value ? 'show' : 'hide')}</button>`);
});
```

(What `foliwake blocks new callout --js` writes. Its `callout.json` has `"ui": { "en": { "hide": "Hide",
"show": "Show" } }` and `"events": { "toggle": { "detail": { "hidden": "boolean", "title": "string" } } }`.)

How fields arrive in `fields` (read from the HTML above, by `data-field`):

| Field | Value |
| --- | --- |
| `heading`, `text`, `quote` | its text (`textContent`, spaces collapsed) |
| `list` | an array of item texts |
| `choices` | an array of `{ id, text, correct }`, plus the `itemQuote` text under its name when there is one |
| `image` | `{ src, srcset, sizes, alt, caption, width, height }` |
| a repeated field (`max` ≠ 1) | an array of the values above |

A field the author left out is absent: give it a default (`{ title = '' }`). `fields` holds text only: for bold
parts, images inside text or references, read the element with `ctx.field('name')`.

`ctx` has:

| Member | Use |
| --- | --- |
| `root`, `host`, `key`, `signal` | The block element; the page host (`lang`, `uiLang`, `theme`, `reducedMotion`, `has()`); its key; aborted on dispose |
| `field(name)` | The field's element |
| `list(name, (item, value, index) => view)` | Each item of a list or choices field; a returned `html` view is rendered into the item |
| `render(() => view, { into })` | Renders a view after the root's children, or into a field or element |
| `state(initial)` | A value; setting `.value` re-renders views and effects |
| `effect(fn)` | Runs now and after each state change; may return a cleanup |
| `on([target,] type, [selector,] handler)` | A listener removed with the block; `target` may be `window` |
| `attrs(el, values)` | Sets or removes attributes (`true` → `""`, `"true"` for `aria-*`) |
| `id(suffix)` | A unique id for `id`, `for`, `aria-controls` |
| `t(key)` | A label from the definition's `ui` (host labels first, then the UI language, then English) |
| `emit(type, detail)` | A bubbling `block:<type>` event with `{ key, block, …detail }`; declare it in `events` |
| `mount(adapter, props, options)` | Mounts a framework view (React through `scripts/react-view.js`) |

The setup may return a cleanup function. Rules from the module contract:

- **Enhance, do not replace.** The authored content stays in the DOM and readable when the script fails or does not
  run. Build new UI, then attach it. Hide authored text only after the enhancement works.
- **Find things by name inside the root:** `ctx.field('items')`, `[data-item]`. Never `root.children[0]`, never a
  page-wide `document.getElementById` for an ID an author could also write, never settings from `window` globals.
- **Author text is text.** Put it into the page with `textContent` or a lit `html` template, never `innerHTML`.
- **Never rewrite an element that holds author content with `textContent`.** `el.textContent = el.textContent.trim()`
  turns links, inline code, bold parts and images into plain text or drops them. Move the author's nodes as they
  are, and trim only the text nodes at the two ends (the start of the first, the end of the last).
- **Imports are relative** (`./helper.js`) or `@foliwake/block-kit`; never `/components/…`. Load nothing from
  other hosts unless the site allows it.
- The name in `defineBlock('<name>', …)` must be the folder's (`LOADER_BLOCK_NAME_MISMATCH` in the browser).
- A failure shows a box above the block on local and preview pages and is logged in the console.

## Accessibility

- Interactive things are real controls: `<button type="button">` for actions, `<a href>` for navigation, form
  controls with labels. Never a clickable `<div>`.
- **Something to click inside a sentence is a `<button type="button">` too**, styled like text (`font: inherit`, no
  border, padding or background). Browsers lay a button out as `inline-block` even with `display: inline`, so it
  does not break across lines: keep its label short, or put the button after the sentence. A `<span role="button">`
  is allowed only when a button cannot do the job (a label that must wrap with the text), and then completely:
  `tabindex="0"`, a name, Enter and Space both activate it (Space on `keyup`, with the page scroll prevented), and
  the reason and the keyboard handling are covered by a test of the site.
- Keep the focus visible (`:focus-visible` outline) and move focus only when the user's action calls for it.
- Use the WAI-ARIA pattern that matches the widget, completely. Tabs: a `role="tablist"` with an `aria-label`,
  `role="tab"` buttons with `aria-selected` and `aria-controls`, `role="tabpanel"` panels with `aria-labelledby`,
  one tab in the tab order (`tabIndex` 0, the others -1), arrow keys, Home and End. A panel gets `tabindex="0"`
  when its first content cannot take the focus (text, a list without links), so the Tab key reaches it. A
  disclosure: a button with `aria-expanded`.
- Labels for screen readers come from the definition's `ui` through `ctx.t`, not from hard-coded English.
- Respect `host.reducedMotion` and `prefers-reduced-motion` for animation.
- Images in fields need alt text from the author (see pages.md); a block never invents alt text.

The core of the [café site][cafe]'s tabs block, `components/cafe-tabs/cafe-tabs.js` (each block is one panel; the
first of a row adds the tabs):

```js
const PANEL_ATTRIBUTES = ['hidden', 'role', 'id', 'tabindex', 'aria-labelledby'];

function tabFor(panel, ctx, index) {
  const tab = document.createElement('button');
  tab.type = 'button';
  tab.textContent = panel.querySelector('[data-field="title"]').textContent;
  ctx.attrs(tab, { role: 'tab', id: ctx.id(`tab-${index}`), 'aria-controls': ctx.id(`panel-${index}`) });
  ctx.attrs(panel, { role: 'tabpanel', id: ctx.id(`panel-${index}`), 'aria-labelledby': ctx.id(`tab-${index}`) });
  panel.tabIndex = 0;
  return tab;
}

function select(tabs, panels, chosen) {
  tabs.forEach((tab, index) => {
    const on = index === chosen;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    panels[index].hidden = !on;
  });
}

/** Gives the panels back as the page wrote them: all shown, one under the other. */
function release(panels) {
  for (const panel of panels) {
    for (const name of PANEL_ATTRIBUTES) panel.removeAttribute(name);
  }
}
```

The setup ends with `return () => { list.remove(); release(panels); };`: the clean-up removes the tab list and
everything the block set on the panels. Without JavaScript all panels show, one under the other, each with its
heading. The same block moves the line after each item's name and price into a `<span>` with the author's nodes
as they are, trimming only the end text nodes, so a link or `code` in the line survives.

## Blocks that reach outside their root

A block works inside its root by default. It may read or change the page outside it only for a page-level purpose
that its definition's `description` and the first comment of its code state. The cases in the public sites:

- an in-page table of contents that marks the section being read (it listens to the window's scroll);
- a block that takes the list right after it (the showroom's `guide-contents` folds the list of sections below it);
- a group of neighbouring blocks (the café's tabs insert one tab list before the first root of the row).

Then:

1. Reach only what the purpose names: the next sibling, neighbours with the same `data-component`, the headings that
   the block's own links point to. No page-wide selector for things an author could also write.
2. Every listener outside the root is removed with the block: `ctx.on(window, 'resize', update)`,
   `ctx.on(matchMedia(query), 'change', adapt)`, or `addEventListener(type, fn, { signal: ctx.signal })` when you
   need an option such as `passive`. A frame or timer callback checks `ctx.signal.aborted` or is cancelled in the
   clean-up.
3. The clean-up removes what the block added outside its root and takes back the attributes it set on other
   elements (the tabs' `release` above).
4. Without JavaScript the page still reads in order: the list stays a list, the panels stay sections.

## Examples

`components/<name>/<name>.example.md` holds examples, each after a line `<!-- example: Title -->`. Text before the
first marker is an introduction. `{#id}` at the end of the title names the example.

```markdown
# Note

A short remark next to the text.

<!-- example: Text only -->

:::note

A note needs only text.

:::

<!-- example: With a title {#titled} -->

:::note

### Remember

The title is optional.

:::
```

- An example is rendered like a page of the site (the site's default dialect), so it may hold prose, several
  blocks and `---` sections. Every example must use its own block.
- Images in examples are files in the block folder: `![A photo](photo.jpg)`. They are site code, committed with
  the block, and not the content folder's pictures. **Recommendation:** leave an optional image field out of the
  examples. When the field is required, add one small neutral picture you made yourself (a plain colour or a
  simple shape, a few KB) to the block folder. Do not copy a site photo there: sites often keep photos in one place
  and test them (the café checks `content/images/photos/` against `photos.json`), unless the site's rules say so.
- Cover each variant and each optional field once. `page check` checks examples like pages, and a code release
  with an invalid example is refused.
- They appear in `foliwake dev` at `/_dev/blocks`, in the authors' catalog `/_foliwake/blocks` on the preview, and
  in `foliwake blocks render` (Storybook).

## Design rules

- **One block, one job.** A block is one kind of thing an author recognises (a note, a set of steps, a quiz). If a
  definition needs many optional fields to cover different cases, make two blocks or a variant.
- **No nesting.** A block cannot contain a block. Sites group neighbouring blocks in code instead (the café's tabs:
  several `cafe-tabs` blocks in a row become one set).
- **One list block or several blocks in a row?** Use one block with a `list` field when each item is one line (a
  name, a price, a sentence) and the items belong to one title. Use several consecutive blocks, grouped by code,
  only when each item needs fields of its own that a line cannot hold: its own heading, a list, a picture field
  (a tab with its title and its list of dishes). Grouping costs JavaScript and a rule for authors ("write them one
  after another"), so prefer the list.
- **Headings made by JavaScript** (an `h3` per item under the block's `h2`) are fine when they fit the page
  outline: one level below the nearest heading above. `page check` does not see them, so check the outline
  yourself; without JavaScript the page must still make sense.
- **Fields are for authors.** Name and label them by what the author writes ("One sentence", "Up to two links"),
  in the order they write it. Prefer plain text with bold or italic parts over many tiny fields.
- **Headings are headings.** A heading field is a title in the page outline: screen readers list it and `{#id}`
  links to it. Never use heading levels only to tell fields apart (`### yes` above one list, `#### no` above the
  next, where neither is a title). Today write such a marker as part of a list item or a paragraph, with bold or
  italic (`- **Yes** The driver may turn.`), or use a variant. A field kind for short markers that are not headings
  is planned; do not invent one.
- **No links in fields today.** A block that needs links uses a reference kind with `href` (pages.md) or leaves the
  link outside the block.
- **Readable without scripts**, and usable by keyboard and screen reader with them.
- **Follow the site.** Its prefix, its tokens, its `AGENTS.md` code rules (line length, small named functions).

## Repeated items and free content (planned)

> **Not available yet.** A container-blocks design is planned. Until it ships, a definition cannot describe a list
> of items that each have several fields, and no field type holds free Markdown (several paragraphs, links,
> tables, other blocks). Do not invent field types, keys or Markdown syntax for them. Today's options: a `list`
> whose items have marked parts the CSS or JavaScript picks out (the café's cards:
> `![…](…) **Name** *4.20* Text`), a repeated field (`max: null`), several blocks in a row grouped by code, or
> default content beside the block, or pictures paired with items by order (below). If none fits, report what is
> missing.

**Marked parts versus parsed text.** Block code may pick the parts of an item **by their Markdown marks and their
order**: the first `<strong>` is the name, the first `<em>` the price, the rest is the description. That is fine,
because the author sees the structure in any Markdown viewer and the line still reads well without JavaScript.
Parsing **words or separators out of plain text** is not: no splitting on `—`, `|` or `;`, no "the last number is
the price", no `key=value` in a sentence.

```markdown
- **Espresso** *2.80* Double shot, our house blend.
```

Fine: the code reads `strong` and `em`. Not fine: `- Espresso | 2.80 | Double shot`, split on `|`.

**The exception: a documented plain-text convention.** Code may read a pattern out of plain text only when all
three hold:

1. the block's definition says it in the field's `label` (`"A name, a colon and the moves"`);
2. the block's `<name>.example.md` shows it;
3. a test of the site checks it on the pages that use it.

The public sites read such patterns: the café's opening hours (`Monday – Friday: 7:00 – 18:00`), the
[kitchen-notes demo][kitchen-notes]'s `10 min hands-on`, `Servings: 4` and `Name: amount`, and the chess demo's
`Name: 1. e4 e5`. Check the three points before you rely on one, then write content exactly as its label says. As
an agent, **never introduce a new pattern**, and do not widen an existing one: when content needs structure that
no field or mark gives, report it. A pattern that misses one of the three points is a defect to report, not an
example to copy.

**Pictures paired with items by order.** A list item can hold a small image among its text (the café's cards).
When each item needs a picture of its own as a field, a block may put a repeated `image` field (`max: null`)
before a `list` field, and its code pairs picture N with item N. Then the label says so ("One picture per item, in
the same order"), the example shows it, and the code leaves extra pictures or items as written instead of failing.
Without JavaScript the pictures show first, then the list.

```markdown
:::steps-pictured

![The can filled to the top.](can.png)

![A finger pressed into the soil.](soil.png)

- Fill the can.
- Check the soil with a finger.

:::
```

## Commands and self-checks

| Command | What it does |
| --- | --- |
| `foliwake blocks new <name> [--js \| --react] [--example]` | Writes the folder; never replaces files; checks the result first |
| `foliwake blocks schema` | Writes `.foliwake/schemas/block-1.schema.json`, the file `$schema` names (`--print` to stdout) |
| `foliwake blocks render [--watch]` | Renders the examples to `.foliwake/stories/` for Storybook; exit 1 on a bad example |
| `foliwake page check` | Checks definitions, examples and pages |
| `foliwake dev --watch` | The site and `/_dev/blocks` at `http://127.0.0.1:3000/`, reloading on save |
| `npx @foliwake/site-check` | The platform's code checks without rendering: definitions, templates, `site.yaml`, layout |

`blocks new` and `blocks schema` are commands of the engine's CLI; a CLI that lacks them still runs `page check` and
`dev`. Then copy a block folder from the site or a starter instead.

**What `blocks new` gives you.** A generic starting point: a title and text, a boxed style on generic variables,
and with `--js` a Hide/Show toggle; its comments name `styles/styles.css` as the source of variables. It also writes
`.foliwake/schemas/` and `.foliwake/types/` (git-ignored; do not commit them). On a site that already has blocks,
copying the **closest existing block** of the site is often the better start: it has the site's prefix, its tokens
(wherever the site keeps them: `styles/styles.css`, or a template stylesheet such as the café's
`templates/cafe/cafe.css`), its comment style and its code rules. Either way, replace everything generic.

Self-check before you hand a block over.

Required:

1. `foliwake page check` reports `0 error(s)` (and no new warnings); every example of the block renders.
2. Pages that already use the block still pass; the site's own tests (`npm test`, if any) pass.
3. Without JavaScript the content is all there: read the HTML (`foliwake blocks render`, or the HTML panel of
   `/_dev/blocks`) and check that the CSS does not hide authored text until the script has run.
4. Every control is a real `<button>` or link with a name, and the keyboard reaches it (read the code if you
   cannot use a browser).

Nice to have, when you can open a browser on `foliwake dev --watch` (it needs Docker for the npm CLI):

5. `/_dev/blocks`: the block at full, tablet and mobile width, in light and dark.
6. The block used with the keyboard only, and with JavaScript turned off in the browser.

Say in the hand-over which of 5 and 6 you did not do. The `$schema` line lets an editor flag definition mistakes as
you type; run `foliwake blocks schema` again after an engine update.

[cafe]: https://github.com/foliwake/foliwake-cafe
[kitchen-notes]: https://github.com/foliwake/foliwake-showroom/tree/main/demos/kitchen-notes
