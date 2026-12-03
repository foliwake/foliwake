// One Google Docs source session (plugin API v1). Observed-current: Google
// offers no API to read a Docs document's structured content at a historical
// revision, so each page is read as it is now and checked against the Drive
// `version` it was listed with, before and after its document JSON and every
// image were acquired. Any difference is SOURCE_CHANGED; newer bytes are never
// labelled with an older revision. Acquired image bytes are retained in the
// scan and served unchanged by readMedia (no second download).
import { randomBytes } from 'node:crypto';

import { createTokenProvider, secretValues } from './auth.js';
import { createSecretRegistry } from './secrets.js';
import { convertTab, inlineImage, referencedInlineObjects } from './convert.js';
import { DOC_MIME, DRIVE_FILES, FOLDER_MIME, createDriveClient } from './drive.js';
import { SourceFailure, checkOperation, isRecord } from './http.js';
import { fetchImage, mediaBaseName } from './media.js';
import { containsTemporaryAccessUrl, redactTemporaryUrls } from './urls.js';
import { bindingOf, documentPathOf, nativeIdOf } from './settings.js';

/** @typedef {import('foliwake/plugin-api').SourceSession} SourceSession */
/** @typedef {import('foliwake/plugin-api').SessionContext} SessionContext */
/** @typedef {import('foliwake/plugin-api').OperationContext} OperationContext */
/** @typedef {import('foliwake/plugin-api').SourceDiagnostic} SourceDiagnostic */
/** @typedef {import('foliwake/plugin-api').PageResult} PageResult */
/** @typedef {import('foliwake/plugin-api').MediaResult} MediaResult */
/** @typedef {import('foliwake/plugin-api').ItemBatch} ItemBatch */
/** @typedef {import('foliwake/plugin-api').ItemDescriptor} ItemDescriptor */
/** @typedef {import('foliwake/plugin-api').Origin} Origin */
/** @typedef {import('./settings.js').Settings} Settings */
/** @typedef {import('./settings.js').PageMapping} PageMapping */

export const NORMALIZATION_VERSION = 'google-docs/1';
export { DRIVE_FILES, DOC_MIME, FOLDER_MIME };
export const DOCS_DOCUMENTS = 'https://docs.googleapis.com/v1/documents';
const FILE_FIELDS = 'id,name,mimeType,version,trashed,parents,driveId';
const PAGE_SIZE = 100;
const GET_BATCH = 20;
const MAX_WARNINGS = 100;

/**
 * @typedef {object} DriveFile
 * @property {string} id
 * @property {string} name
 * @property {string} mimeType
 * @property {string | null} version
 * @property {boolean} trashed
 * @property {string[]} parents
 * @property {string | null} driveId
 */

/**
 * @typedef {object} Step
 * @property {'folder' | 'mapped'} phase
 * @property {string | null} pageToken
 * @property {number} index
 */

/**
 * @typedef {object} Scan
 * @property {string} id
 * @property {{ id: string, driveId: string | null } | null} folder
 * @property {Set<string> | null} scope
 * @property {Map<string, { documentId: string, mapping: PageMapping | null, revision: string | null }>} listed
 * @property {Map<string, string | null>} seenDocs
 * @property {Map<string, Step>} steps
 * @property {Map<string, ItemBatch>} results
 * @property {Map<string, { nativeId: string, bytes: Uint8Array, mediaType: string, revision: string | null }>} media
 * @property {number} seq
 */

/** @param {unknown} value @returns {DriveFile | null} */
function driveFile(value) {
  if (!isRecord(value) || typeof value.id !== 'string') return null;
  return {
    id: value.id,
    name: typeof value.name === 'string' ? value.name : '',
    mimeType: typeof value.mimeType === 'string' ? value.mimeType : '',
    version: typeof value.version === 'string' && /^\d{1,30}$/.test(value.version) ? value.version : null,
    trashed: value.trashed === true,
    parents: Array.isArray(value.parents) ? value.parents.filter((p) => typeof p === 'string') : [],
    driveId: typeof value.driveId === 'string' ? value.driveId : null,
  };
}

/** Every tab of a document in reading order (child tabs after their parent). @param {unknown} tabs */
function flattenTabs(tabs) {
  /** @type {any[]} */
  const out = [];
  const visit = (/** @type {unknown} */ list) => {
    for (const tab of Array.isArray(list) ? list : []) {
      out.push(tab);
      visit(tab?.childTabs);
    }
  };
  visit(tabs);
  return out;
}

/**
 * Every image contentUri of a document (all tabs, inline and positioned).
 * @param {unknown} doc
 * @returns {string[]}
 */
function accessUris(doc) {
  /** @type {string[]} */
  const uris = [];
  const fromObjects = (/** @type {unknown} */ map, /** @type {'inlineObjectProperties' | 'positionedObjectProperties'} */ key) => {
    if (!isRecord(map)) return;
    for (const object of Object.values(map)) {
      const uri = isRecord(object) ? object[key]?.embeddedObject?.imageProperties?.contentUri : undefined;
      if (typeof uri === 'string' && uri.length >= 8) uris.push(uri);
    }
  };
  const tabs = isRecord(doc) ? [...flattenTabs(doc.tabs).map((t) => t?.documentTab), doc] : [];
  for (const tab of tabs) {
    if (!isRecord(tab)) continue;
    fromObjects(tab.inlineObjects, 'inlineObjectProperties');
    fromObjects(tab.positionedObjects, 'positionedObjectProperties');
  }
  return uris;
}

/** The path of a URL (a capability lives in it, too), or the URL. @param {string} uri */
function uriPath(uri) {
  try {
    const path = new URL(uri).pathname;
    return path.length >= 12 ? path : uri;
  } catch {
    return uri;
  }
}

/**
 * @param {Settings} settings
 * @param {SessionContext} ctx
 * @returns {SourceSession}
 */
export function createSession(settings, ctx) {
  const sourceId = ctx.sourceId;
  const runtimeSecrets = createSecretRegistry(ctx);
  const tokens = createTokenProvider(settings.auth, ctx.credentials, runtimeSecrets);
  const credentialSecrets = secretValues(ctx.credentials);
  const binding = bindingOf(settings);
  /** @type {Map<string, Scan>} */
  const scans = new Map();
  /** @type {Map<string, PageMapping[]>} */
  const mappingsByDoc = new Map();
  /** @type {Map<string, PageMapping>} */
  const mappingsByNative = new Map();
  for (const mapping of settings.pages) {
    mappingsByDoc.set(mapping.documentId, [...(mappingsByDoc.get(mapping.documentId) ?? []), mapping]);
    mappingsByNative.set(nativeIdOf(mapping), mapping);
  }
  const mappedDocs = [...mappingsByDoc.keys()];
  let closed = false;
  const assertOpen = () => {
    if (closed) throw new Error('google-docs: the session is closed');
  };

  /**
   * @param {Pick<SourceDiagnostic, 'code' | 'operation' | 'message'> & Partial<SourceDiagnostic>} partial
   * @returns {SourceDiagnostic}
   */
  const diagnostic = (partial) => {
    const d = { severity: /** @type {const} */ ('error'), nativeId: null, origin: null, fix: null, retryable: false, source: sourceId, ...partial };
    // Last layer: no temporary access URL in any diagnostic text.
    return { ...d, message: redactTemporaryUrls(d.message), fix: d.fix === null ? null : redactTemporaryUrls(d.fix) };
  };

  /**
   * @param {SourceFailure} failure
   * @param {SourceDiagnostic['operation']} operation
   * @param {string | null} nativeId
   * @param {Origin | null} origin
   */
  const fromFailure = (failure, operation, nativeId, origin) =>
    diagnostic({ code: failure.code, operation, nativeId, origin: failure.origin ?? origin, message: failure.message, fix: failure.fix, retryable: failure.retryable });

  // Drive access (src/drive.js, shared with google-drive-markdown): one token refresh on a 401.
  const drive = createDriveClient(tokens);
  const getJson = drive.getJson;

  /** @param {OperationContext} op @param {string} id @returns {Promise<DriveFile | null>} */
  async function getFile(op, id, what = 'Drive file metadata') {
    const json = await drive.getFile(op, id, FILE_FIELDS, what);
    return json === null ? null : driveFile(json);
  }

  /** @param {OperationContext} op @param {string} folderId @returns {Promise<{ id: string, driveId: string | null }>} */
  const openFolder = (op, folderId) => drive.openFolder(op, folderId, FILE_FIELDS);

  /**
   * One page of the folder's Google Docs.
   * @param {OperationContext} op
   * @param {{ id: string, driveId: string | null }} folder
   * @param {string | null} pageToken
   */
  async function listFolder(op, folder, pageToken) {
    const page = await drive.listChildren(op, folder, pageToken, { fields: FILE_FIELDS, pageSize: PAGE_SIZE, mimeType: DOC_MIME });
    /** @type {DriveFile[]} */
    const files = [];
    for (const raw of page.files) {
      const file = driveFile(raw);
      if (file) files.push(file);
    }
    return { files, next: page.next };
  }

  /** Markdown with backslash escapes removed: a secret must not hide behind escaping. */
  const unescaped = (/** @type {string} */ text) => text.replace(/\\([!-/:-@[-`{-~])/g, '$1');
  /** Whether a credential value occurs in `text`. */
  const leaks = (/** @type {string} */ text) => [...credentialSecrets, ...runtimeSecrets.values()].some((secret) => text.includes(secret));

  return {
    async checkConnection(op) {
      assertOpen();
      const target = settings.folderId !== null ? `Google Drive folder ${settings.folderId}` : `${mappedDocs.length} Google Docs document(s)`;
      /** @type {SourceDiagnostic[]} */
      const diagnostics = [];
      try {
        if (settings.folderId !== null) {
          const folder = await openFolder(op, settings.folderId);
          // The whole folder (bounded by maxItems and the request budget), to compare with the mapping.
          /** @type {Set<string>} */
          const present = new Set();
          let pageToken = null;
          do {
            const page = await listFolder(op, folder, pageToken);
            for (const file of page.files) if (file.mimeType === DOC_MIME && !file.trashed) present.add(file.id);
            if (present.size > op.limits.maxItems) throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `the folder holds more than ${op.limits.maxItems} documents`, { fix: 'Raise the item limit or split the folder.' });
            pageToken = page.next;
          } while (pageToken !== null);
          const unmapped = [...present].filter((id) => !mappingsByDoc.has(id)).length;
          if (unmapped > 0 && settings.unmappedDocuments === 'error') {
            diagnostics.push(diagnostic({ code: 'SOURCE_CONFIG_INVALID', severity: 'warning', operation: 'checkConnection', message: `${unmapped} document(s) in the folder have no page mapping; a sync reports them as errors`, fix: 'Add them to settings.pages or set unmappedDocuments to "ignore".' }));
          }
          // Mapped documents not in the folder are left out of a sync (their published pages stay).
          const absent = mappedDocs.filter((id) => !present.has(id));
          for (const id of absent.slice(0, MAX_WARNINGS)) {
            const pages = (mappingsByDoc.get(id) ?? []).map((m) => m.path).join(', ');
            diagnostics.push(diagnostic({ code: 'SOURCE_ITEM_MISSING', severity: 'warning', operation: 'checkConnection', nativeId: id, message: `mapped document ${id} (${pages}) is not in folder ${settings.folderId}; a sync leaves it out and its published page stays until it is unpublished explicitly`, fix: 'Move the document back into the folder, or remove its page mapping.' }));
          }
          if (present.size === 0) diagnostics.push(diagnostic({ code: 'SOURCE_EMPTY_DISCOVERY', severity: 'warning', operation: 'checkConnection', message: `folder ${settings.folderId} exists but contains no Google Docs documents` }));
        } else {
          for (const id of mappedDocs.slice(0, GET_BATCH)) {
            const file = await getFile(op, id);
            if (!file || file.trashed || file.mimeType !== DOC_MIME) {
              diagnostics.push(diagnostic({ code: 'SOURCE_ITEM_MISSING', operation: 'checkConnection', nativeId: id, message: `document ${id} is ${!file ? 'not found or not shared with this source' : file.trashed ? 'in the trash' : 'not a Google Docs document'}`, fix: 'Check the document ID and share the document with the service account or the authorizing user (Viewer).' }));
            }
          }
          if (mappedDocs.length > GET_BATCH) diagnostics.push(diagnostic({ code: 'SOURCE_LIMIT_EXCEEDED', severity: 'warning', operation: 'checkConnection', message: `checked the first ${GET_BATCH} of ${mappedDocs.length} documents` }));
        }
      } catch (error) {
        if (!(error instanceof SourceFailure)) throw error;
        return { ok: false, target, revision: null, binding, diagnostics: [...diagnostics, fromFailure(error, 'checkConnection', null, null)] };
      }
      const ok = !diagnostics.some((d) => d.severity === 'error');
      ctx.logger.info(`google-docs ${sourceId}: connection check ${ok ? 'passed' : 'found problems'}`);
      return { ok, target, revision: null, binding, diagnostics };
    },

    async beginScan(scope, op) {
      assertOpen();
      // Fails early (and visibly) on credentials, quota or a missing folder; never an empty scan.
      const folder = settings.folderId !== null ? await openFolder(op, settings.folderId) : null;
      if (!folder) await tokens.get(op);
      const id = `gd_${randomBytes(8).toString('hex')}`;
      scans.set(id, {
        id,
        folder,
        scope: scope.kind === 'items' ? new Set(scope.nativeIds) : null,
        listed: new Map(),
        seenDocs: new Map(),
        steps: new Map(),
        results: new Map(),
        media: new Map(),
        seq: 0,
      });
      ctx.logger.info(`google-docs ${sourceId}: scan started (${folder ? 'folder' : 'document list'})`);
      return { scanId: id, consistency: 'observed-current', revision: null, binding };
    },

    async listItems(scanId, cursor, op) {
      assertOpen();
      const scan = scans.get(scanId);
      if (!scan) throw new Error('google-docs: unknown scan');
      const key = cursor ?? '';
      const cached = scan.results.get(key);
      if (cached) return { ...cached, items: [...cached.items] };
      /** @type {Step | undefined} */
      const step = cursor === null ? { phase: scan.folder && !scan.scope ? 'folder' : 'mapped', pageToken: null, index: 0 } : scan.steps.get(cursor);
      if (!step) throw new Error('google-docs: invalid cursor');
      checkOperation(op);
      /** @type {ItemDescriptor[]} */
      const items = [];
      const add = (/** @type {string} */ nativeId, /** @type {string} */ documentId, /** @type {PageMapping | null} */ mapping, /** @type {string | null} */ revision, /** @type {string} */ title) => {
        if (scan.scope && !scan.scope.has(nativeId)) return;
        if (scan.listed.has(nativeId)) return;
        scan.listed.set(nativeId, { documentId, mapping, revision });
        if (scan.listed.size > op.limits.maxItems) {
          throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `the source lists more than ${op.limits.maxItems} pages`, { fix: 'Raise the item limit or split the folder.' });
        }
        const safeTitle = title && !containsTemporaryAccessUrl(title) ? title.slice(0, 500) : '';
        items.push({ nativeId, revision, ...(safeTitle ? { title: safeTitle } : {}) });
      };
      /** @type {Step | null} */
      let next = null;
      if (step.phase === 'folder' && scan.folder) {
        const page = await listFolder(op, scan.folder, step.pageToken);
        for (const file of page.files) {
          if (file.mimeType !== DOC_MIME || file.trashed) continue;
          if (scan.seenDocs.has(file.id)) {
            if (scan.seenDocs.get(file.id) !== file.version) throw new SourceFailure('SOURCE_CHANGED', `document ${file.id} changed while the folder was listed`, { retryable: true, fix: 'Sync again.' });
            continue;
          }
          scan.seenDocs.set(file.id, file.version);
          const mappings = mappingsByDoc.get(file.id);
          if (mappings) for (const mapping of mappings) add(nativeIdOf(mapping), file.id, mapping, file.version, file.name);
          else if (settings.unmappedDocuments === 'error') add(file.id, file.id, null, file.version, file.name);
        }
        if (page.next !== null) next = { phase: 'folder', pageToken: page.next, index: 0 };
        else {
          // Discovery is the folder's content: mapped documents not in it are not listed.
          // Before declaring the listing complete (possibly empty), re-check that the folder
          // still exists and is readable — a vanished or inaccessible folder is never "empty".
          await openFolder(op, scan.folder.id);
          next = null;
        }
      } else {
        // Item-scoped scans (both modes) and the explicit document list: every
        // relevant mapped document, read one by one with files.get.
        // - Folder mode: a document not (or no longer) in the folder is not
        //   listed, like in a full folder listing.
        // - Document-list mode: every configured document is listed; a missing
        //   one (404, trashed, not a Doc) has revision null and readPage returns
        //   `missing`, so the new snapshot is not selected. Access (403) and
        //   temporary errors (429, 5xx, network) throw with their own code.
        const wanted = (/** @type {string} */ docId) => !scan.scope || (mappingsByDoc.get(docId) ?? []).some((m) => scan.scope?.has(nativeIdOf(m))) || scan.scope.has(docId);
        const candidates = [...new Set([...mappedDocs, ...(scan.folder && scan.scope && settings.unmappedDocuments === 'error' ? [...scan.scope].filter((n) => !mappingsByNative.has(n)) : [])])].filter(wanted);
        const batch = candidates.slice(step.index, step.index + GET_BATCH);
        for (const docId of batch) {
          const file = await getFile(op, docId);
          const usable = file !== null && !file.trashed && file.mimeType === DOC_MIME;
          if (scan.folder && !(usable && file.parents.includes(scan.folder.id))) continue;
          const revision = usable ? file.version : null;
          const title = file?.name ?? '';
          if (scan.seenDocs.has(docId) && scan.seenDocs.get(docId) !== revision) throw new SourceFailure('SOURCE_CHANGED', `document ${docId} changed while the source was listed`, { retryable: true });
          scan.seenDocs.set(docId, revision);
          const mappings = mappingsByDoc.get(docId);
          if (mappings) for (const mapping of mappings) add(nativeIdOf(mapping), docId, mapping, revision, title);
          else add(docId, docId, null, revision, title);
        }
        const end = step.index + batch.length;
        next = end < candidates.length ? { phase: 'mapped', pageToken: null, index: end } : null;
      }
      /** @type {ItemBatch} */
      let batch;
      if (next === null) batch = { items, next: null, complete: true };
      else {
        scan.seq += 1;
        const nextKey = `${scan.id}.${scan.seq}`;
        scan.steps.set(nextKey, next);
        batch = { items, next: nextKey, complete: false };
      }
      scan.results.set(key, batch);
      if (batch.complete) ctx.logger.info(`google-docs ${sourceId}: listed ${scan.listed.size} page(s)`);
      return { ...batch, items: [...items] };
    },

    async readPage(request, op) {
      assertOpen();
      const scan = scans.get(request.scanId);
      if (!scan) throw new Error('google-docs: unknown scan');
      const { nativeId } = request;
      const listed = scan.listed.get(nativeId);
      /** @type {Origin} */
      const docOrigin = { kind: 'element', document: listed?.documentId ?? nativeId, tab: listed?.mapping?.tabId ?? null, element: 'document', field: null };
      /** @returns {PageResult} */
      const missing = (/** @type {string} */ message, /** @type {string | null} */ fix = null) => ({ kind: 'missing', nativeId, diagnostic: diagnostic({ code: 'SOURCE_ITEM_MISSING', severity: 'warning', operation: 'readPage', nativeId, origin: docOrigin, message, fix }) });
      /** @returns {PageResult} */
      const fail = (/** @type {SourceFailure} */ failure) => ({ kind: 'error', nativeId, diagnostic: fromFailure(failure, 'readPage', nativeId, docOrigin), retryable: failure.retryable, retryAfterMs: failure.retryAfterMs });
      if (!listed) return missing('this item was not listed by the scan');
      const { documentId, mapping } = listed;
      if (!mapping) {
        return fail(new SourceFailure('SOURCE_CONFIG_INVALID', `document ${documentId} in the folder has no page mapping`, { fix: `Add { "documentId": "${documentId}", "path": "/…" } to settings.pages, or set unmappedDocuments to "ignore".` }));
      }
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(request.pageId) || request.pageId.length > 64) throw new Error('google-docs: the engine-assigned page ID is invalid');
      try {
        const before = await getFile(op, documentId);
        if (!before) return missing(`document ${documentId} was not found or is no longer shared with this source`, 'Check that the document exists and is shared (Viewer).');
        if (before.trashed) return missing(`document ${documentId} is in the trash`);
        if (before.mimeType !== DOC_MIME) throw new SourceFailure('SOURCE_UNSUPPORTED', `${documentId} is not a Google Docs document`, { fix: 'Map only Google Docs documents (no shortcuts, Word files or PDFs).' });
        if (scan.folder && !before.parents.includes(scan.folder.id)) return missing(`document ${documentId} is no longer in folder ${scan.folder.id}`, 'Move it back into the folder or remove its mapping.');
        if (before.version !== request.expectedRevision) {
          throw new SourceFailure('SOURCE_CHANGED', `document ${documentId} changed after it was listed (Drive version ${request.expectedRevision ?? 'none'} → ${before.version ?? 'none'})`, { retryable: true, fix: 'Sync again.' });
        }
        const doc = await getJson(op, `${DOCS_DOCUMENTS}/${encodeURIComponent(documentId)}?includeTabsContent=true&suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS`, 'Google Docs document', { allow404: true });
        if (doc === null) return missing(`document ${documentId} was not found or is no longer shared with this source`);
        if (!isRecord(doc) || doc.documentId !== documentId) throw new SourceFailure('SOURCE_UNAVAILABLE', 'Google Docs answered for another document', { retryable: true });

        // ---- tab selection (explicit when the document has several tabs)
        let tabs = flattenTabs(doc.tabs);
        if (tabs.length === 0 && isRecord(doc.body)) tabs = [{ tabProperties: { tabId: null }, documentTab: doc }];
        /** @type {any} */
        let tab;
        if (mapping.tabId !== null) {
          tab = tabs.find((t) => t?.tabProperties?.tabId === mapping.tabId);
          if (!tab) return missing(`document ${documentId} has no tab ${mapping.tabId}`, 'Correct the tabId of this page mapping.');
        } else if (tabs.length === 1) tab = tabs[0];
        else {
          const names = tabs.slice(0, 10).map((t) => `${t?.tabProperties?.tabId} ${JSON.stringify(String(t?.tabProperties?.title ?? ''))}`).join(', ');
          throw new SourceFailure('SOURCE_UNSUPPORTED', `document ${documentId} has ${tabs.length} tabs (${names}${tabs.length > 10 ? ', …' : ''}); the page mapping must select one`, { fix: `Set settings.pages[${mapping.index}].tabId, or add one mapping per tab.` });
        }
        const tabId = typeof tab?.tabProperties?.tabId === 'string' ? tab.tabProperties.tabId : null;
        const content = tab?.documentTab;
        if (!isRecord(content)) throw new SourceFailure('SOURCE_UNAVAILABLE', 'Google Docs returned a tab without content', { retryable: true });

        // ---- images: acquired now, retained for readMedia
        const document = documentPathOf(mapping);
        const mediaDir = `./${document.replace(/\.md$/, '')}-media`;
        /** @type {Map<string, { name: string }>} */
        const names = new Map();
        /** @type {Array<{ objectId: string, name: string, handle: string, bytes: Uint8Array, mediaType: string }>} */
        const acquired = [];
        for (const objectId of referencedInlineObjects(content)) {
          const image = inlineImage(content, objectId);
          if (!image.ok) continue; // the converter reports it with its location
          let fetched;
          try {
            fetched = await fetchImage(op, image.contentUri);
          } catch (error) {
            if (error instanceof SourceFailure && error.origin === null) error.origin = { kind: 'element', document: documentId, tab: tabId, element: `inline object ${objectId}`, field: null };
            throw error;
          }
          const base = mediaBaseName(nativeId, objectId);
          const name = `${mediaDir}/${base}.${fetched.extension}`;
          names.set(objectId, { name });
          acquired.push({ objectId, name, handle: `img_${base}`, bytes: fetched.bytes, mediaType: fetched.mediaType });
        }

        // ---- the revision must not have moved while the document and its images were read
        const after = await getFile(op, documentId);
        if (!after || after.trashed || after.version !== before.version) {
          throw new SourceFailure('SOURCE_CHANGED', `document ${documentId} changed while it was read`, { retryable: true, fix: 'Sync again.' });
        }

        const title = mapping.title ?? (typeof doc.title === 'string' && doc.title.trim() !== '' ? doc.title.trim() : before.name.trim());
        const converted = convertTab({
          documentId,
          tabId,
          tab: content,
          frontMatter: { id: request.pageId, path: mapping.path, title, description: mapping.description, lang: mapping.lang, mappingIndex: mapping.index },
          images: names,
        });
        const [firstError] = converted.errors;
        if (firstError) {
          const more = converted.errors.length - 1;
          throw new SourceFailure(firstError.code, `${firstError.message}${more > 0 ? ` (and ${more} more problem(s) in this document)` : ''}`, { fix: firstError.fix, origin: firstError.origin });
        }
        const markdown = new TextEncoder().encode(converted.markdown);
        if (markdown.byteLength > op.limits.maxPageBytes) throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `the converted page has ${markdown.byteLength} bytes (limit ${op.limits.maxPageBytes})`, { fix: 'Split the document into several pages (tabs).' });
        if (leaks(converted.markdown) || leaks(unescaped(converted.markdown)) || leaks(title)) throw new SourceFailure('SOURCE_INVALID_OUTPUT', `document ${documentId} contains a credential value of this source`, { fix: 'Remove the secret from the document and rotate the credential.' });

        const warnings0 = converted.warnings.map((w) => ({ ...w, message: redactTemporaryUrls(w.message) }));
        const exposed = [converted.markdown, unescaped(converted.markdown), JSON.stringify({ ranges: converted.ranges, warnings: warnings0, media: acquired.map((a) => [a.name, a.handle]) })].join('\n');
        if (containsTemporaryAccessUrl(exposed) || accessUris(doc).some((uri) => exposed.includes(uri) || exposed.includes(uriPath(uri)))) {
          throw new SourceFailure('SOURCE_INVALID_OUTPUT', `document ${documentId} contains a temporary Google access URL (for example an image download link) in its text`, { fix: 'Remove the URL from the document text; insert images as images.' });
        }
        for (const item of acquired) scan.media.set(item.handle, { nativeId, bytes: item.bytes, mediaType: item.mediaType, revision: before.version });
        const warnings = warnings0.slice(0, MAX_WARNINGS).map((w) => diagnostic({ code: w.code, severity: 'warning', operation: 'readPage', nativeId, origin: w.origin, message: w.message, fix: w.fix }));
        if (converted.warnings.length > MAX_WARNINGS) warnings.push(diagnostic({ code: 'SOURCE_UNSUPPORTED', severity: 'warning', operation: 'readPage', nativeId, origin: docOrigin, message: `${converted.warnings.length - MAX_WARNINGS} more warning(s) omitted` }));
        return {
          kind: 'ready',
          nativeId,
          pageId: request.pageId,
          revision: before.version,
          normalizationVersion: NORMALIZATION_VERSION,
          fetchedAt: new Date().toISOString(),
          document,
          markdown,
          locations: { kind: 'ranges', ranges: converted.ranges },
          media: acquired.map((item) => ({ name: item.name, handle: item.handle, origin: converted.imageOrigins.get(item.objectId) ?? docOrigin })),
          diagnostics: warnings,
        };
      } catch (error) {
        if (error instanceof SourceFailure) return fail(error);
        throw error;
      }
    },

    async readMedia(request, op) {
      assertOpen();
      const scan = scans.get(request.scanId);
      if (!scan) throw new Error('google-docs: unknown scan');
      /** @returns {MediaResult} */
      const fail = (/** @type {string} */ code, /** @type {string} */ message) => ({ kind: 'error', diagnostic: diagnostic({ code, operation: 'readMedia', nativeId: request.nativeId, message }), retryable: false, retryAfterMs: null });
      const entry = scan.media.get(request.handle);
      // Handles are opaque; only ones this scan issued for this page are served.
      if (!entry || entry.nativeId !== request.nativeId) return fail('SOURCE_INVALID_OUTPUT', 'unknown media handle');
      if (op.signal.aborted) return { kind: 'error', diagnostic: diagnostic({ code: 'SOURCE_CANCELLED', operation: 'readMedia', nativeId: request.nativeId, message: 'the operation was cancelled', retryable: true }), retryable: true, retryAfterMs: null };
      if (entry.bytes.byteLength > op.limits.maxMediaBytes) return fail('SOURCE_LIMIT_EXCEEDED', `the image has ${entry.bytes.byteLength} bytes (limit ${op.limits.maxMediaBytes})`);
      return { kind: 'ready', bytes: new Uint8Array(entry.bytes), mediaType: entry.mediaType, revision: entry.revision };
    },

    async close() {
      closed = true;
      scans.clear();
      tokens.invalidate();
    },
  };
}
