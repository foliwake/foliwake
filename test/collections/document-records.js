// A model of places and its collection read from documents, in two languages, for the tests of document collections.
// Not a test file: the tests import it.
import { checkCollectionSite, parseCollection, parseModel } from '@foliwake/tabular-core';

export const ROOT = 'place-records';

export const PLACE_MODEL = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'name', type: 'string', required: true, public: true, localized: true },
    { name: 'notes', type: 'markdown', localized: true },
    { name: 'elevation', type: 'int', public: true },
  ],
  display: { label: 'name' },
};

/** The collection file; `source`: absent, the primary source; `path`: where the documents are. */
export function placesConfig({ name = 'events', model = 'event', source, path = ROOT } = {}) {
  return {
    schema: 'foliwake-collection/1',
    model,
    from: {
      ...(source ? { source } : {}),
      path,
      documents: {
        primaryLanguage: 'en',
        languages: ['en', 'fr'],
        metadata: { elevation: 'meters' },
        sections: { name: { en: 'Name', fr: 'Nom' }, notes: { en: 'Notes' } },
      },
    },
    rows: { acknowledge: `every row of ${name} is public` },
  };
}

/** The parsed code with that one collection. */
export function placesCode(options = {}) {
  const { name = 'events', model = 'event' } = options;
  const collection = parseCollection(name, JSON.stringify(placesConfig(options)));
  return checkCollectionSite([parseModel(model, JSON.stringify(PLACE_MODEL))], [collection]);
}

export const SECRET_NOTE = 'only for the editors';

/** Also valid page front matter would not make a page of it: see `asPage`. */
export const english = (title, meters = 1) =>
  `---\nmeters: ${meters}\n---\n\n# Name\n\n${title}\n\n## Notes\n\n${SECRET_NOTE}\n`;
export const french = (title) => `# Nom\n\n${title}\n`;

/** A document that would be a page if nothing kept it private. */
export const asPage = (id) =>
  `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n\n# Name\n\n${id}\n\n## Notes\n\n${SECRET_NOTE}\n`;

/** `count` records in both languages, by path below `prefix`. */
export function placeFiles(count, prefix = `${ROOT}/`) {
  const files = {};
  for (let n = 0; n < count; n += 1) {
    files[`${prefix}place-${n}/en.md`] = english(`Place ${n}`, n);
    files[`${prefix}place-${n}/fr.md`] = french(`Lieu ${n}`);
  }
  return files;
}
