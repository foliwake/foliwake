// languages: the list of links right after this block is the site's language switcher.
// Page-level purpose: it reads the other languages of the page from <head>, where the engine writes them for a page
// that has counterparts, and points each link of that list to this page in its language. Without JavaScript, and
// for a language the page is not written in, a link leads to the start page of its language, as the author wrote it.
import { defineBlock } from '@foliwake/block-kit';

/** The languages of this page as the engine tells them, itself too: [{ lang, path }]. None for a page alone. */
function translations() {
  const told = document.head.querySelector('script[data-foliwake="translations"]');
  return told ? JSON.parse(told.textContent) : [];
}

const sameTag = (one, other) => one.toLowerCase() === other.toLowerCase();

/** The language of this page: as the engine names it among its languages, else the `lang` of the document. */
function languageHere(facts) {
  const own = facts.find((fact) => fact.path === location.pathname);
  return own ? own.lang : document.documentElement.lang;
}

/** One item of the list: its link, and the tag the author wrote after it. */
function entryOf(item) {
  const link = item.querySelector('a');
  const tag = item.querySelector('code')?.textContent.trim();
  return link && tag ? { link, tag, start: link.getAttribute('href') } : null;
}

/** Points the link to this page in its language, when there is one, and says which language it is. */
function point({ link, tag }, facts, here) {
  const counterpart = facts.find((fact) => sameTag(fact.lang, tag));
  if (counterpart) link.setAttribute('href', counterpart.path);
  link.setAttribute('hreflang', tag);
  link.setAttribute('lang', tag);
  if (sameTag(tag, here)) link.setAttribute('aria-current', 'true');
}

/** Gives the link back as the author wrote it. */
function release({ link, start }) {
  link.setAttribute('href', start);
  for (const name of ['hreflang', 'lang', 'aria-current']) link.removeAttribute(name);
}

export default defineBlock('languages', (fields, ctx) => {
  const list = ctx.root.nextElementSibling;
  if (list?.tagName !== 'UL') return undefined;
  const entries = [...list.children].map(entryOf).filter(Boolean);
  const facts = translations();
  const here = languageHere(facts);
  for (const entry of entries) point(entry, facts, here);
  return () => entries.forEach(release);
});
