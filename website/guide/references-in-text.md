# References in text

A reference names an entry of a table instead of repeating it: a label by its number, an article of a law, a row of a
collection. Which references your site has depends on its code.

## Labels, articles and other kinds {#reference-kinds}

When the site code declares a reference kind (a file `references/<kind>.json`, for example `sign` or `law`), write a reference as inline code or as a link:

```markdown
Water at `sign:2.4`. See [Morning and evening together](law:article_29_10).
```

`` `sign:2.4` `` becomes the sign's picture, with its name (in the page language) as the alternative text; `[text](law:…)` keeps your text and becomes a link or a marked term. Which table entry is used depends on a page field the table names, such as `country: ge`. It works in running text, headings, tables and the fields of blocks.

- To show the text itself, put a space after the colon: `` `sign: 2.4` ``, or use a code block.
- An unknown value (`` `sign:2.44` ``) is a warning: the page is published, the code stays visible and is marked, and the warning suggests the nearest value. A value that does not look like one (`` `sign:2,4` ``) stays plain code, with a warning.
- A page without the field the table needs (`country`) is an error: add it to the front matter, or ask for it in the source's mapping rule.

The tables are site code: they change with a code release, and a page shows the table of the code it was prepared with. See the contract, [content-components.md §3.7](https://github.com/foliwake/foliwake/blob/main/docs/contracts/content-components.md#37-inline-references-amendment-2026-11-16-additive-to-html-contract-2).

## Entities of a collection {#entity-references}

On a site with [collections](/guide/structured-content), a reference can also name a row of a collection's table by its
key, in the same two forms:

```markdown
In 1859 `events:qld-1859` split the north from New South Wales. See [how Queensland began](events:qld-1859).
```

`` `events:qld-1859` `` shows the row's label (and, on hover, its title) as the model's `display` says;
`[text](events:…)` keeps your text. The preview shows the values of the table as the last sync kept it (or as a working
folder has it), and the page remembers the version of the table it showed, so an edit of another row does not change
it.

- An unknown key is an error: the page is left out of the preview, and the message repeats your reference.
- A model whose display is a picture shows `` `marks:1.1` `` as the picture, with the row's alt text;
  `[text](marks:1.1)` uses your text as the alt text. See [pictures](/guide/structured-content#picture).
- A scoped collection reads the page field it names (`region: xa` in the front matter), and a localized value
  follows the page's `lang`. See [structured content](/guide/structured-content#scope).
- A reviewed publication (`foliwake publish … --expect <preview release>`) publishes the page with the values you saw
  in that preview, even when the table changed since; in a linked project folder `foliwake publish`
  names your last preview by itself. A rollback brings back the values the page had. See [structured content](/guide/structured-content#publish).
