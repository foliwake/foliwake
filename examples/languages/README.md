# A site in two languages, with a language switcher

The example of the guide [A site in several languages](../../website/guide/languages.md): English in the root of the
site, German below `/de`, and a block that makes a list of links the language switcher.

| File | Purpose |
|---|---|
| `site.yaml` | Names the header page, and says which folder holds which language |
| `content/nav.md` | The header page: the block `languages`, then a link to the start page of each language |
| `content/*.md`, `content/de/*.md` | The pages, each with its own `lang`; `/de/contact` exists in German only |
| `components/languages/` | The block: its definition, its styles and its script |

The engine writes the other languages of a page into its `<head>`, as data. The script of the block reads them and
points each link of the list to the page the reader is on, in that language. Without JavaScript, and for a language
the page is not written in, a link leads to the start page of its language.

To try it, copy the files over a site made by `foliwake create`, which brings the loader script and the styles, and
run `foliwake dev`. The block goes by the tags of the languages and not by the addresses, so it is the same for a site
whose addresses end with the language (`endings` in `site.yaml`).

The tests `test/blocks/language-switcher.test.js` and `test/blocks/language-switcher-browser.test.js` run the example
in both forms of address, the second in a browser under the strict Content-Security-Policy of live pages.

The page `/blocks` that a created site comes with has no `lang`, so `foliwake dev` warns of it
(`CONTENT_LANGUAGE_LEFT_OUT`): write `lang: en` into it, or remove the page.
