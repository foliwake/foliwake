// A fake Google Drive and Docs for `foliwake drive to-docs --tree … --upload` tests: folders and documents are
// kept in memory with their parents, `files.list` answers by parent, name and type (as drive.file would: only
// what the tool created), an upload becomes a document whose content is the Docs form of the source lesson it
// was made from (found by its folder path in the tree; kept as a FakeDoc, so batchUpdate stamps its named ranges):
// the form `drive to-docs` writes by default (answer IDs the text would not give typed), or with `stamped` the
// bare form --stamp-ids uploads; each picture is served as the lesson's image file.
// `failOnce` makes chosen requests answer an HTTP error once (`created: true`: the upload happened anyway).
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { lessonDocument } from '../../dist/sources/docs-migration/lesson-model.js';
import { typedDocument } from '../../dist/sources/docs-migration/versions.js';
import { FakeDoc } from './docs-fake-api.js';

/** The document as `drive to-docs` writes it without --stamp-ids (versions.ts typedDocument). */
async function typedForm(source, model, pack) {
  const images = new Map();
  for (const image of model.images)
    images.set(image.objectId, new Uint8Array(await readFile(path.resolve(path.dirname(source), decodeURI(image.url)))));
  const typed = await typedDocument(model.document, model.ids, images, { pack, authoringDefault: 'blocks-v3', title: 'ru' });
  return typed.document;
}

const FOLDER = 'application/vnd.google-apps.folder';
const DOC = 'application/vnd.google-apps.document';

export function fakeGoogle({ tree, rootId, pack, stamped = false }) {
  const files = new Map([[rootId, { id: rootId, name: '(new root)', mimeType: FOLDER, parents: [] }]]);
  const calls = [];
  const failures = [];
  const docs = new Map();
  let next = 1;

  /** The folder path of `id` below the folder that mirrors the tree (the root's first child). */
  const pathOf = (id) => {
    const names = [];
    for (let file = files.get(id); file && file.parents[0] !== rootId; file = files.get(file.parents[0])) names.unshift(file.name);
    return names;
  };
  const add = (file) => {
    const id = `${file.mimeType === FOLDER ? 'fold' : 'doc'}${String(next++).padStart(6, '0')}`;
    files.set(id, { ...file, id });
    return id;
  };

  async function documentOf(file) {
    const source = path.join(tree, ...pathOf(file.parents[0]), `${file.name}.md`);
    const model = lessonDocument(await readFile(source, 'utf8'), pack, 'ru');
    if (!docs.has(file.id)) {
      const document = stamped ? structuredClone(model.document) : await typedForm(source, model, pack);
      for (const [objectId, object] of Object.entries(document.tabs[0].documentTab.inlineObjects ?? {})) {
        object.inlineObjectProperties.embeddedObject.imageProperties.contentUri = `https://images.invalid/${file.id}/${objectId}`;
      }
      docs.set(file.id, new FakeDoc(document));
    }
    return { document: docs.get(file.id).json(), doc: docs.get(file.id), model, source };
  }

  async function answer(url, init) {
    const method = init.method ?? 'GET';
    const u = new URL(url);
    if (u.pathname === '/drive/v3/files' && method === 'GET') return list(u.searchParams.get('q'));
    if (u.pathname === '/drive/v3/files' && method === 'POST') {
      const meta = JSON.parse(init.body);
      return Response.json({ id: add({ ...meta }), mimeType: meta.mimeType });
    }
    if (u.pathname === '/upload/drive/v3/files') {
      const meta = JSON.parse(/\r\n\r\n(\{.*?\})\r\n/s.exec(Buffer.from(init.body).toString('latin1'))[1]);
      return Response.json({ id: add({ name: meta.name, mimeType: DOC, parents: meta.parents }), name: meta.name, mimeType: DOC });
    }
    if (u.hostname === 'docs.googleapis.com' && u.pathname.endsWith(':batchUpdate')) {
      const file = files.get(decodeURIComponent(u.pathname.split('/').pop().replace(/:batchUpdate$/, '')));
      return (await documentOf(file)).doc.batchUpdate(JSON.parse(init.body));
    }
    if (u.hostname === 'docs.googleapis.com') {
      const file = files.get(decodeURIComponent(u.pathname.split('/').pop()));
      return file ? Response.json((await documentOf(file)).document) : new Response('not found', { status: 404 });
    }
    if (u.hostname === 'images.invalid') return image(u.pathname.split('/'));
    return new Response('not found', { status: 404 });
  }

  function list(q) {
    const [, parent, name, mimeType] = /^'(.*?)' in parents and name = '(.*?)' and mimeType = '(.*?)'/.exec(q);
    const found = [...files.values()].filter((f) => f.parents[0] === parent && f.name === name && f.mimeType === mimeType);
    return Response.json({ files: found.map(({ id, name: n }) => ({ id, name: n })) });
  }

  async function image([, docId, objectId]) {
    const { model, source } = await documentOf(files.get(docId));
    const picture = model.images.find((i) => i.objectId === objectId);
    return new Response(await readFile(path.resolve(path.dirname(source), picture.url)));
  }

  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET' });
    const failure = failures.find((f) => !f.used && f.match(url, init));
    if (failure) {
      failure.used = true;
      if (failure.created) await answer(url, init);
      return new Response('{}', { status: failure.status });
    }
    return answer(url, init);
  };

  return {
    fetchImpl,
    calls,
    files,
    pathOf,
    authorizeImpl: async () => 'ya29.fake-owner-token',
    failOnce: (match, status, created = false) => failures.push({ match, status, created, used: false }),
    uploads: () => calls.filter((c) => c.url.includes('/upload/drive/v3/files')).length,
    docs,
    foldersCreated: () => calls.filter((c) => c.method === 'POST' && c.url.startsWith('https://www.googleapis.com/drive/v3/files')).length,
  };
}
