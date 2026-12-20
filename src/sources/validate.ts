// Runtime validators for every plugin boundary:
// descriptors and every value a plugin returns. TypeScript declarations are
// erased at run time, so the engine checks each value and copies only the
// declared fields; a violation becomes SOURCE_INVALID_OUTPUT for that item or
// operation (the coordinator decides). Validators never throw.
import { parseObjectSchema } from './schema.js';
import type {
  ConfigValidation,
  ConnectionResult,
  CredentialField,
  FieldDiagnostic,
  ItemBatch,
  ItemDescriptor,
  LocationMap,
  MediaReference,
  MediaResult,
  ObservedValues,
  Origin,
  PageResult,
  PluginDescriptor,
  ScanHandle,
  TableFileResult,
  SourceDiagnostic,
} from './plugin-api.js';

export type Checked<T> = { ok: true; value: T } | { ok: false; problem: string };

export const PLUGIN_ID = /^[a-z][a-z0-9-]{1,39}$/;
const ENV_FIELD = /^[a-z][a-zA-Z0-9_]{0,39}$/;
const MAX_TEXT = 4000;
const MAX_ID = 1024;
/** Upper bound of a plugin's declared capabilities.concurrentReads. */
export const MAX_CONCURRENT_READS = 8;
const MAX_LIST = 10000;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown, max = MAX_TEXT): value is string => typeof value === 'string' && value.length <= max;
const isNullableText = (value: unknown, max = MAX_TEXT): value is string | null => value === null || isText(value, max);
/** Optional content fingerprints (items, media references): absent, null, or 1–200 printable ASCII characters. */
const isFingerprint = (value: unknown): value is string | null | undefined => value === undefined || value === null || (typeof value === 'string' && /^[\x21-\x7e]{1,200}$/.test(value));
const FINGERPRINT_PROBLEM = 'fingerprint must be absent, null or 1–200 printable ASCII characters';
const isPositive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
const ok = <T>(value: T): Checked<T> => ({ ok: true, value });
const bad = <T>(problem: string): Checked<T> => ({ ok: false, problem });

const OPERATIONS: readonly SourceDiagnostic['operation'][] = ['validateConfig', 'checkConnection', 'scan', 'list', 'readPage', 'readMedia', 'readTableFile', 'sync'];
const isOperation = (value: unknown): value is SourceDiagnostic['operation'] => OPERATIONS.some((operation) => operation === value);

// ---------------------------------------------------------------- descriptor

function checkCredentialFields(value: unknown): Checked<CredentialField[]> {
  if (!Array.isArray(value) || value.length > 20) return bad('credentialSchema must be a list of at most 20 fields');
  const fields: CredentialField[] = [];
  const names = new Set<string>();
  for (const [i, field] of value.entries()) {
    if (!isRecord(field)) return bad(`credentialSchema[${i}] must be an object`);
    const { name, label, required, description } = field;
    if (typeof name !== 'string' || !ENV_FIELD.test(name)) return bad(`credentialSchema[${i}].name must match ${ENV_FIELD}`);
    if (names.has(name)) return bad(`credentialSchema names "${name}" twice`);
    names.add(name);
    if (!isText(label, 200) || typeof required !== 'boolean' || !isText(description)) return bad(`credentialSchema[${i}] needs label, required and description`);
    fields.push({ name, label, required, description });
  }
  return ok(fields);
}

function checkHelp(value: unknown): Checked<PluginDescriptor['help']> {
  if (!isRecord(value)) return bad('help must be an object');
  const { summary, links, supported, unsupported } = value;
  if (!isText(summary)) return bad('help.summary must be a string');
  if (!Array.isArray(links) || links.length > 20) return bad('help.links must be a list');
  const checkedLinks: Array<{ label: string; url: string }> = [];
  for (const link of links) {
    if (!isRecord(link) || !isText(link.label, 200) || !isText(link.url, 2000) || !/^https?:\/\//.test(link.url)) return bad('help.links entries need a label and an http(s) url');
    checkedLinks.push({ label: link.label, url: link.url });
  }
  const strings = (list: unknown): list is string[] => Array.isArray(list) && list.length <= 100 && list.every((s) => isText(s, 500));
  if (!strings(supported) || !strings(unsupported)) return bad('help.supported and help.unsupported must be lists of strings');
  return ok({ summary, links: checkedLinks, supported: [...supported], unsupported: [...unsupported] });
}

/**
 * A plugin descriptor. `apiVersion` other than 1 is reported as such
 * (`incompatible: true`), so the registry can name SOURCE_API_INCOMPATIBLE.
 */
export function validateDescriptor(value: unknown): Checked<PluginDescriptor> & { incompatible?: boolean } {
  if (!isRecord(value)) return bad('the descriptor must be an object');
  const { id, displayName, packageVersion, apiVersion, normalizationVersion, configSchema, credentialSchema, capabilities, help } = value;
  if (typeof id !== 'string' || !PLUGIN_ID.test(id)) return bad(`descriptor.id must match ${PLUGIN_ID}`);
  if (apiVersion !== 1) return { ok: false, problem: `plugin "${id}" declares apiVersion ${JSON.stringify(apiVersion)}; this engine supports apiVersion 1`, incompatible: true };
  if (!isText(displayName, 100) || displayName.trim() === '') return bad(`plugin "${id}": displayName must be a non-empty string`);
  if (!isText(packageVersion, 100)) return bad(`plugin "${id}": packageVersion must be a string`);
  if (!isText(normalizationVersion, 100) || normalizationVersion === '') return bad(`plugin "${id}": normalizationVersion must be a non-empty string`);
  const parsedSchema = parseObjectSchema(configSchema);
  if (!parsedSchema.schema) return bad(`plugin "${id}": ${parsedSchema.problems.join('; ')}`);
  const credentials = checkCredentialFields(credentialSchema);
  if (!credentials.ok) return bad(`plugin "${id}": ${credentials.problem}`);
  if (!isRecord(capabilities)) return bad(`plugin "${id}": capabilities must be an object`);
  const { readMode, media, originKinds, preservesLayout, concurrentReads, dialects, scopedListing } = capabilities;
  if (scopedListing !== undefined && typeof scopedListing !== 'boolean') return bad(`plugin "${id}": capabilities.scopedListing must be a boolean`);
  if (dialects !== undefined && !dialectsOk(dialects)) return bad(`plugin "${id}": capabilities.dialects must list authoring dialects (blocks-v3)`);
  if (concurrentReads !== undefined && !(Number.isInteger(concurrentReads) && (concurrentReads as number) >= 1 && (concurrentReads as number) <= MAX_CONCURRENT_READS)) return bad(`plugin "${id}": capabilities.concurrentReads must be an integer from 1 to ${MAX_CONCURRENT_READS}`);
  if (readMode !== 'immutable-revision' && readMode !== 'observed-current') return bad(`plugin "${id}": capabilities.readMode must be immutable-revision or observed-current`);
  if (typeof media !== 'boolean' || typeof preservesLayout !== 'boolean') return bad(`plugin "${id}": capabilities.media and capabilities.preservesLayout must be booleans`);
  if (!Array.isArray(originKinds) || originKinds.length === 0) return bad(`plugin "${id}": capabilities.originKinds must list file and/or element`);
  const kinds: Array<'file' | 'element'> = [];
  for (const kind of originKinds) {
    if (kind !== 'file' && kind !== 'element') return bad(`plugin "${id}": capabilities.originKinds must list file and/or element`);
    kinds.push(kind);
  }
  const checkedHelp = checkHelp(help);
  if (!checkedHelp.ok) return bad(`plugin "${id}": ${checkedHelp.problem}`);
  return ok({
    id,
    displayName,
    packageVersion,
    apiVersion: 1,
    normalizationVersion,
    configSchema: parsedSchema.schema,
    credentialSchema: credentials.value,
    capabilities: { readMode, media, originKinds: kinds, preservesLayout, ...(concurrentReads === undefined ? {} : { concurrentReads: concurrentReads as number }), ...(dialects === undefined ? {} : { dialects: [...(dialects as string[])] }), ...(scopedListing === undefined ? {} : { scopedListing }) },
    help: checkedHelp.value,
  });
}

/** capabilities.dialects: distinct known dialect names. */
function dialectsOk(value: unknown): boolean {
  if (!Array.isArray(value) || new Set(value).size !== value.length) return false;
  return value.every((dialect) => dialect === 'blocks-v3');
}

// ---------------------------------------------------------------- results

export function validateConfigValidation(value: unknown): Checked<ConfigValidation> {
  if (!isRecord(value)) return bad('validateConfig must return { ok: true } or { ok: false, diagnostics }');
  if (value.ok === true) return ok({ ok: true });
  if (value.ok !== false || !Array.isArray(value.diagnostics) || value.diagnostics.length === 0 || value.diagnostics.length > 100) return bad('validateConfig must return { ok: true } or { ok: false, diagnostics: [...] }');
  const diagnostics: FieldDiagnostic[] = [];
  for (const d of value.diagnostics) {
    if (!isRecord(d) || !isText(d.field, 200) || !isText(d.code, 100) || !isText(d.message)) return bad('validateConfig diagnostics need field, code and message');
    diagnostics.push({ field: d.field, code: d.code, message: d.message });
  }
  return ok({ ok: false, diagnostics });
}

export function validateOrigin(value: unknown): Checked<Origin> {
  if (!isRecord(value)) return bad('origin must be an object');
  if (value.kind === 'file') {
    const { file, line, column } = value;
    if (!isText(file, 1000) || !isPositive(line) || !isPositive(column)) return bad('a file origin needs file, line and column');
    return ok({ kind: 'file', file, line, column });
  }
  if (value.kind === 'element') {
    const { document, tab, element, field } = value;
    if (!isText(document, 1000) || !isNullableText(tab, 1000) || !isText(element, 1000) || !isNullableText(field, 1000)) return bad('an element origin needs document, tab, element and field');
    return ok({ kind: 'element', document, tab, element, field });
  }
  return bad('origin.kind must be file or element');
}

const checkNullableOrigin = (value: unknown): Checked<Origin | null> => (value === null ? ok(null) : validateOrigin(value));

export function validateDiagnostic(value: unknown): Checked<SourceDiagnostic> {
  if (!isRecord(value)) return bad('a diagnostic must be an object');
  const { code, severity, operation, source, nativeId, origin, message, fix, retryable } = value;
  if (!isText(code, 100) || !/^[A-Z][A-Z0-9_]*$/.test(code)) return bad('diagnostic.code must be an upper-case code');
  if (severity !== 'error' && severity !== 'warning') return bad('diagnostic.severity must be error or warning');
  if (!isOperation(operation)) return bad('diagnostic.operation is not a known operation');
  if (!isText(source, 100) || !isNullableText(nativeId, MAX_ID) || !isText(message) || !isNullableText(fix) || typeof retryable !== 'boolean') return bad('diagnostic needs source, nativeId, message, fix and retryable');
  const checkedOrigin = checkNullableOrigin(origin);
  if (!checkedOrigin.ok) return bad(`diagnostic: ${checkedOrigin.problem}`);
  return ok({ code, severity, operation, source, nativeId, origin: checkedOrigin.value, message, fix, retryable });
}

function checkDiagnostics(value: unknown): Checked<SourceDiagnostic[]> {
  if (!Array.isArray(value) || value.length > 1000) return bad('diagnostics must be a list');
  const out: SourceDiagnostic[] = [];
  for (const d of value) {
    const checked = validateDiagnostic(d);
    if (!checked.ok) return checked;
    out.push(checked.value);
  }
  return ok(out);
}

export function validateConnectionResult(value: unknown): Checked<ConnectionResult> {
  if (!isRecord(value) || typeof value.ok !== 'boolean' || !isText(value.target, 2000) || !isNullableText(value.revision, MAX_ID) || !isNullableText(value.binding, MAX_ID)) return bad('checkConnection must return { ok, target, revision, binding, diagnostics }');
  const diagnostics = checkDiagnostics(value.diagnostics);
  if (!diagnostics.ok) return diagnostics;
  return ok({ ok: value.ok, target: value.target, revision: value.revision, binding: value.binding, diagnostics: diagnostics.value });
}

export function validateScanHandle(value: unknown): Checked<ScanHandle> {
  if (!isRecord(value)) return bad('beginScan must return { scanId, consistency, revision, binding }');
  const { scanId, consistency, revision, binding, listed } = value;
  if (!isText(scanId, MAX_ID) || scanId === '') return bad('scanId must be a non-empty string');
  if (consistency !== 'immutable-revision' && consistency !== 'observed-current') return bad('consistency must be immutable-revision or observed-current');
  if (!isNullableText(revision, MAX_ID)) return bad('revision must be a string or null');
  if (consistency === 'immutable-revision' && revision === null) return bad('an immutable-revision scan must name its pinned revision');
  if (!isNullableText(binding, MAX_ID) || binding === '') return bad('binding must be a non-empty string or null');
  if (listed !== undefined && listed !== 'scope') return bad("listed must be 'scope' or absent");
  return ok({ scanId, consistency, revision, binding, ...(listed === 'scope' ? { listed } : {}) });
}

/** The longest editor name kept (ItemDescriptor.modifiedBy). */
export const MAX_EDITOR_NAME = 80;

/**
 * ItemDescriptor.modifiedAt / modifiedBy: display-only metadata. Never a reason to refuse a batch: a
 * value that is not a valid ISO time or a usable name is dropped. A name keeps printable text only
 * (control and bidirectional-override characters removed, whitespace collapsed), at most 80 characters.
 */
function displayOnly(item: Record<string, unknown>): Pick<ItemDescriptor, 'modifiedAt' | 'modifiedBy'> {
  const out: Pick<ItemDescriptor, 'modifiedAt' | 'modifiedBy'> = {};
  const at = item.modifiedAt;
  if (typeof at === 'string' && at.length <= 40 && /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(at) && !Number.isNaN(Date.parse(at))) out.modifiedAt = at;
  const by = item.modifiedBy;
  const name = isRecord(by) && typeof by.name === 'string' ? editorName(by.name) : null;
  if (name !== null) out.modifiedBy = { name };
  return out;
}

/** An editor's display name as shown (plain text, at most MAX_EDITOR_NAME characters), or null when nothing usable is left. */
export function editorName(raw: string): string | null {
  const text = raw
    .slice(0, 1000)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text === '') return null;
  const chars = [...text];
  return chars.length > MAX_EDITOR_NAME ? `${chars.slice(0, MAX_EDITOR_NAME - 1).join('').trimEnd()}…` : text;
}

export function validateItemBatch(value: unknown): Checked<ItemBatch> {
  if (!isRecord(value)) return bad('listItems must return { items, next, complete }');
  const { items, next, complete } = value;
  if (!Array.isArray(items) || items.length > MAX_LIST) return bad('items must be a list');
  if (typeof complete !== 'boolean' || !isNullableText(next, MAX_ID)) return bad('next must be a string or null and complete a boolean');
  if (complete && next !== null) return bad('a complete batch must not name a next cursor');
  if (!complete && next === null) return bad('an incomplete batch must name a next cursor (or the scan is not complete)');
  const checked: ItemDescriptor[] = [];
  for (const item of items) {
    if (!isRecord(item) || !isText(item.nativeId, MAX_ID) || item.nativeId === '' || !isNullableText(item.revision, MAX_ID)) return bad('every item needs a non-empty nativeId and a revision (string or null)');
    if (item.title !== undefined && !isText(item.title, 500)) return bad('item.title must be a string');
    if (item.path !== undefined && (!isText(item.path, 1000) || item.path === '')) return bad('item.path must be a non-empty document path');
    if (!isFingerprint(item.fingerprint)) return bad(FINGERPRINT_PROBLEM);
    checked.push({
      nativeId: item.nativeId,
      revision: item.revision,
      ...(item.title === undefined ? {} : { title: item.title }),
      ...(item.path === undefined ? {} : { path: item.path }),
      ...(item.fingerprint === undefined ? {} : { fingerprint: item.fingerprint }),
      ...displayOnly(item),
    });
  }
  return ok({ items: checked, next, complete });
}

export function validateLocationMap(value: unknown): Checked<LocationMap> {
  if (!isRecord(value)) return bad('locations must be an object');
  if (value.kind === 'identity') return isText(value.file, 1000) ? ok({ kind: 'identity', file: value.file }) : bad('identity locations need a file');
  if (value.kind !== 'ranges' || !Array.isArray(value.ranges) || value.ranges.length > MAX_LIST) return bad('locations.kind must be identity or ranges');
  const ranges: Array<{ fromLine: number; toLine: number; origin: Origin }> = [];
  for (const range of value.ranges) {
    if (!isRecord(range) || !isPositive(range.fromLine) || !isPositive(range.toLine) || range.toLine < range.fromLine) return bad('every range needs fromLine <= toLine');
    const origin = validateOrigin(range.origin);
    if (!origin.ok) return bad(`range: ${origin.problem}`);
    ranges.push({ fromLine: range.fromLine, toLine: range.toLine, origin: origin.value });
  }
  return ok({ kind: 'ranges', ranges });
}

function checkMediaReferences(value: unknown): Checked<MediaReference[]> {
  if (!Array.isArray(value) || value.length > 1000) return bad('media must be a list of at most 1000 references');
  const out: MediaReference[] = [];
  for (const ref of value) {
    if (!isRecord(ref) || !isText(ref.name, 1000) || ref.name === '' || !isText(ref.handle, MAX_ID) || ref.handle === '') return bad('every media reference needs a name and a handle');
    const origin = checkNullableOrigin(ref.origin);
    if (!origin.ok) return bad(`media reference: ${origin.problem}`);
    if (!isFingerprint(ref.fingerprint)) return bad(`media reference: ${FINGERPRINT_PROBLEM}`);
    out.push({ name: ref.name, handle: ref.handle, origin: origin.value, ...(ref.fingerprint === undefined ? {} : { fingerprint: ref.fingerprint }) });
  }
  return ok(out);
}

const isBytes = (value: unknown): value is Uint8Array => value instanceof Uint8Array;

const OBSERVED_KEY = /^[a-z][a-z0-9_]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** PageResult `observed`: at most 32 keys, string (≤ 8192, no control characters) or null values. */
export function validateObserved(value: unknown): Checked<ObservedValues | undefined> {
  if (value === undefined) return ok(undefined);
  if (!isRecord(value)) return bad('observed must be an object of string or null values');
  const entries = Object.entries(value);
  if (entries.length > 32) return bad('observed has more than 32 keys');
  const out: ObservedValues = {};
  for (const [key, v] of entries) {
    if (!OBSERVED_KEY.test(key)) return bad(`observed key ${JSON.stringify(key.slice(0, 80))} is not [a-z][a-z0-9_]* (at most 64 characters)`);
    if (v !== null && (typeof v !== 'string' || v.length > 8192 || CONTROL.test(v))) return bad(`observed.${key} must be null or a string of at most 8192 characters without control characters`);
    out[key] = v;
  }
  return ok(out);
}

/** A readPage result for `request` (nativeId and pageId must match it). */
export function validatePageResult(value: unknown, request: { nativeId: string; pageId: string }): Checked<PageResult> {
  if (!isRecord(value)) return bad('readPage must return a page result object');
  if (value.nativeId !== request.nativeId) return bad(`readPage answered for item ${JSON.stringify(value.nativeId)}, not the requested one`);
  const nativeId = request.nativeId;
  switch (value.kind) {
    case 'ready': {
      const { pageId, revision, normalizationVersion, fetchedAt, document, markdown, locations, media, diagnostics, observed } = value;
      if (pageId !== request.pageId) return bad('the ready page does not carry the engine-assigned pageId');
      if (!isNullableText(revision, MAX_ID) || !isText(normalizationVersion, 100) || !isText(fetchedAt, 100) || Number.isNaN(Date.parse(fetchedAt))) return bad('a ready page needs revision, normalizationVersion and an ISO fetchedAt');
      if (!isText(document, 1000) || document === '') return bad('a ready page needs a document path');
      if (!isBytes(markdown)) return bad('markdown must be a Uint8Array');
      const checkedLocations = validateLocationMap(locations);
      if (!checkedLocations.ok) return checkedLocations;
      const checkedMedia = checkMediaReferences(media);
      if (!checkedMedia.ok) return checkedMedia;
      const checkedDiagnostics = checkDiagnostics(diagnostics);
      if (!checkedDiagnostics.ok) return checkedDiagnostics;
      if (checkedDiagnostics.value.some((d) => d.severity === 'error')) return bad('a ready page carries an error diagnostic; errors are `kind: "error"` results');
      const checkedObserved = validateObserved(observed);
      if (!checkedObserved.ok) return checkedObserved;
      return ok({
        kind: 'ready',
        nativeId,
        pageId: request.pageId,
        revision,
        normalizationVersion,
        fetchedAt,
        document,
        markdown: new Uint8Array(markdown),
        locations: checkedLocations.value,
        media: checkedMedia.value,
        diagnostics: checkedDiagnostics.value,
        ...(checkedObserved.value === undefined ? {} : { observed: checkedObserved.value }),
      });
    }
    case 'missing': {
      const diagnostic = validateDiagnostic(value.diagnostic);
      if (!diagnostic.ok) return bad(`missing: ${diagnostic.problem}`);
      return ok({ kind: 'missing', nativeId, diagnostic: diagnostic.value });
    }
    case 'error': {
      const diagnostic = validateDiagnostic(value.diagnostic);
      if (!diagnostic.ok) return bad(`error: ${diagnostic.problem}`);
      const { retryable, retryAfterMs } = value;
      if (typeof retryable !== 'boolean' || (retryAfterMs !== null && !(typeof retryAfterMs === 'number' && Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0))) return bad('an error result needs retryable and retryAfterMs');
      return ok({ kind: 'error', nativeId, diagnostic: diagnostic.value, retryable, retryAfterMs });
    }
    default:
      return bad('page result kind must be ready, missing or error (v1 has no `unchanged`)');
  }
}

export function validateMediaResult(value: unknown): Checked<MediaResult> {
  if (!isRecord(value)) return bad('readMedia must return a media result object');
  if (value.kind === 'ready') {
    const { bytes, mediaType, revision } = value;
    if (!isBytes(bytes) || !isText(mediaType, 200) || !/^[a-z]+\/[a-z0-9.+-]+$/.test(mediaType) || !isNullableText(revision, MAX_ID)) return bad('ready media needs bytes (Uint8Array), a media type and a revision');
    return ok({ kind: 'ready', bytes: new Uint8Array(bytes), mediaType, revision });
  }
  if (value.kind === 'error') {
    const diagnostic = validateDiagnostic(value.diagnostic);
    if (!diagnostic.ok) return bad(`media error: ${diagnostic.problem}`);
    const { retryable, retryAfterMs } = value;
    if (typeof retryable !== 'boolean' || (retryAfterMs !== null && !(typeof retryAfterMs === 'number' && Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0))) return bad('a media error needs retryable and retryAfterMs');
    return ok({ kind: 'error', diagnostic: diagnostic.value, retryable, retryAfterMs });
  }
  return bad('media result kind must be ready or error');
}

/** A `readTableFile` result for `path`: the bytes of that file, missing, or an error. */
export function validateTableFileResult(value: unknown, path: string): Checked<TableFileResult> {
  if (!isRecord(value)) return bad('readTableFile must return a table file result object');
  if (value.path !== path) return bad(`readTableFile answered for another path than ${path}`);
  if (value.kind === 'ready') {
    const { bytes, revision } = value;
    const valid = isBytes(bytes) && isNullableText(revision, MAX_ID);
    if (!valid) return bad('a ready table file needs bytes and a revision');
    return ok({ kind: 'ready', path, bytes: new Uint8Array(bytes), revision });
  }
  const diagnostic = validateDiagnostic(value.diagnostic);
  if (!diagnostic.ok) return bad(`table file ${String(value.kind)}: ${diagnostic.problem}`);
  if (value.kind === 'missing') return ok({ kind: 'missing', path, diagnostic: diagnostic.value });
  if (value.kind !== 'error') return bad('table file result kind must be ready, missing or error');
  const { retryable, retryAfterMs } = value;
  const isWait = typeof retryAfterMs === 'number' && Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0;
  const wait = retryAfterMs === null || isWait;
  if (typeof retryable !== 'boolean' || !wait) return bad('a table file error needs retryable and retryAfterMs');
  const after = retryAfterMs as number | null;
  return ok({ kind: 'error', path, diagnostic: diagnostic.value, retryable, retryAfterMs: after });
}
