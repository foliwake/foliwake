// Everything the golden vectors of docs/contracts/structured-content.md §9 pin, computed from inputs.json with the
// library: collection versions, mapping digests, derivation records, uses records and bindings.
// build.mjs writes the result to expected.json; the tests compute it again and compare, and replay every binding
// from the rows of the versions it names.

/** The models and collections of one vector site, parsed and checked as a code release would be. */
export function siteOf(lib, site) {
  const text = (value) => JSON.stringify(value);
  const models = Object.entries(site.models).map(([name, json]) => lib.parseModel(name, text(json)));
  const collections = Object.entries(site.collections).map(([name, json]) => lib.parseCollection(name, text(json)));
  return lib.checkCollectionSite(models, collections);
}

function modelOf(site, collectionName) {
  return site.models.get(site.collections.get(collectionName).model);
}

function versionOf(lib, site, name, rows) {
  return lib.collectionVersion(modelOf(site, name), site.collections.get(name), rows);
}

/** The rows a use reads per collection: the base rows, or those of its row set for that set's collection. */
function rowsOf(inputs, use) {
  const rows = { ...inputs.rows };
  const set = use?.rowSet === undefined ? null : inputs.rowSets[use.rowSet];
  if (set !== null) rows[set.collection] = set.rows;
  return rows;
}

/** Every version of the vectors: each site's collections over the base rows and over each matching row set. */
function allVersions(lib, inputs, sites) {
  const out = [];
  for (const [siteName, site] of Object.entries(sites)) {
    for (const name of site.collections.keys()) {
      out.push({ key: `${siteName}/${name}`, site, name, rows: inputs.rows[name] });
      for (const [setName, set] of Object.entries(inputs.rowSets)) {
        if (set.collection === name) out.push({ key: `${siteName}/${name}@${setName}`, site, name, rows: set.rows });
      }
    }
  }
  return out.map((entry) => ({ ...entry, version: versionOf(lib, entry.site, entry.name, entry.rows) }));
}

function versionsOf(lib, versions) {
  const out = {};
  for (const { key, site, name, version } of versions) {
    const mapping = lib.digestOf(lib.mappingBlob(modelOf(site, name), site.collections.get(name)));
    out[key] = { id: version.id, record: version.record, mapping };
  }
  return out;
}

function derivationsOf(lib, inputs, versions) {
  return inputs.derivations.map((derivation) => {
    const found = versions.find((v) => v.key === `${derivation.site}/${derivation.collection}`);
    const model = modelOf(found.site, found.name);
    const mapping = lib.digestOf(lib.mappingBlob(model, found.site.collections.get(found.name)));
    const record = lib.derivationRecord(found.version, lib.digestOf(inputs.tables[derivation.table]), mapping);
    return { name: derivation.name, record, digest: lib.digestOf(record) };
  });
}

/** Finds rows by key, as a page's resolver finds them in its bound versions. */
function resolverOf(site, rows) {
  return (field, key) => {
    const collection = site.collections.get(field.collection);
    const model = site.models.get(collection.model);
    const row = rows[collection.name].find((r) => r[model.key] === key);
    if (row === undefined) throw new Error(`vector: no ${field.collection}:${key}`);
    return { collection: collection.name, scope: '', model, row };
  };
}

/** The uses of one vector use over `rows` (collection → rows): what a page renders from its bound versions. */
export function usesOf(lib, inputs, site, use, rows) {
  const [collection, key] = use.as.split(':');
  const model = modelOf(site, collection);
  const target = resolverOf(site, rows);
  const occurrence = {
    occ: use.occ,
    collection,
    scope: '',
    model,
    fields: use.fields,
    options: inputs.options,
    target,
  };
  if (key === '*') return lib.usesOfCollection({ ...occurrence, rows: rows[collection] });
  const row = rows[collection].find((r) => r[model.key] === key);
  return lib.usesOfEntity({ ...occurrence, key, row, files: use.files });
}

function bindingsOf(lib, inputs, sites) {
  return inputs.uses.map((use) => {
    const site = sites[use.site];
    const rows = rowsOf(inputs, use);
    const uses = usesOf(lib, inputs, site, use, rows);
    const named = [...new Set(uses.map((u) => u.as.split(':')[0]))];
    const bound = Object.fromEntries(named.map((name) => [name, versionOf(lib, site, name, rows[name]).id]));
    const { binding, record } = lib.entityBinding(uses, bound);
    return { name: use.name, uses, binding, recordBytes: record.length };
  });
}

/** Version ID → its rows blob, for replaying a binding from the versions it names. */
export function rowsByVersion(lib, inputs) {
  const sites = Object.fromEntries(Object.entries(inputs.sites).map(([name, site]) => [name, siteOf(lib, site)]));
  return new Map(allVersions(lib, inputs, sites).map(({ version }) => [version.id, version.blobs.rows]));
}

/** The expected values of every vector. */
export function computeVectors(lib, inputs) {
  const sites = Object.fromEntries(Object.entries(inputs.sites).map(([name, site]) => [name, siteOf(lib, site)]));
  const versions = allVersions(lib, inputs, sites);
  return {
    normalizer: lib.NORMALIZER,
    versions: versionsOf(lib, versions),
    derivations: derivationsOf(lib, inputs, versions),
    bindings: bindingsOf(lib, inputs, sites),
  };
}
