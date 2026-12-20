// Everything the golden vectors of docs/contracts/structured-content.md §9 pin, computed from inputs.json with the
// library: collection versions, mapping digests, derivation records, uses records and bindings.
// build.mjs writes the result to expected.json; the tests compute it again and compare.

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

function versionOf(lib, site, rows, name) {
  return lib.collectionVersion(modelOf(site, name), site.collections.get(name), rows[name]);
}

function versionsOf(lib, sites, rows) {
  const out = {};
  for (const [siteName, site] of Object.entries(sites)) {
    for (const name of site.collections.keys()) {
      const version = versionOf(lib, site, rows, name);
      const mapping = lib.digestOf(lib.mappingBlob(modelOf(site, name), site.collections.get(name)));
      out[`${siteName}/${name}`] = { id: version.id, record: version.record, mapping };
    }
  }
  return out;
}

function derivationsOf(lib, inputs, sites, versions) {
  return inputs.derivations.map((derivation) => {
    const site = sites[derivation.site];
    const version = versionOf(lib, site, inputs.rows, derivation.collection);
    const mapping = versions[`${derivation.site}/${derivation.collection}`].mapping;
    const record = lib.derivationRecord(version, lib.digestOf(inputs.tables[derivation.table]), mapping);
    return { name: derivation.name, record, digest: lib.digestOf(record) };
  });
}

/** Finds rows by key in the vector's rows, as a page's resolver finds them in bound versions. */
function resolverOf(site, rows) {
  return (field, key) => {
    const collection = site.collections.get(field.collection);
    const model = site.models.get(collection.model);
    const row = rows[collection.name].find((r) => r[model.key] === key);
    if (row === undefined) throw new Error(`vector: no ${field.collection}:${key}`);
    return { collection: collection.name, scope: '', model, row };
  };
}

function usesOf(lib, inputs, site, use) {
  const [collection, key] = use.as.split(':');
  const model = modelOf(site, collection);
  const occurrence = {
    occ: use.occ,
    collection,
    scope: '',
    model,
    fields: use.fields,
    options: inputs.options,
    target: resolverOf(site, inputs.rows),
  };
  if (key === '*') return lib.usesOfCollection({ ...occurrence, rows: inputs.rows[collection] });
  const found = inputs.rows[collection].find((r) => r[model.key] === key);
  const row = { ...found, ...(use.edit ?? {}) };
  return lib.usesOfEntity({ ...occurrence, key, row, files: use.files });
}

function bindingsOf(lib, inputs, sites, versions) {
  return inputs.uses.map((use) => {
    const uses = usesOf(lib, inputs, sites[use.site], use);
    const named = [...new Set(uses.map((u) => u.as.split(':')[0]))];
    const bound = Object.fromEntries(named.map((name) => [name, versions[`${use.site}/${name}`].id]));
    const { binding, record } = lib.entityBinding(uses, bound);
    return { name: use.name, uses, binding, recordBytes: record.length };
  });
}

/** The expected values of every vector. */
export function computeVectors(lib, inputs) {
  const sites = Object.fromEntries(Object.entries(inputs.sites).map(([name, site]) => [name, siteOf(lib, site)]));
  const versions = versionsOf(lib, sites, inputs.rows);
  return {
    normalizer: lib.NORMALIZER,
    versions,
    derivations: derivationsOf(lib, inputs, sites, versions),
    bindings: bindingsOf(lib, inputs, sites, versions),
  };
}
