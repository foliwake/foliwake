// Shared fixtures of the tabular tests.

/** A valid one-dataset document; `change` edits the dataset before it is written as JSON. */
export function documentText(change = (d) => d) {
  const dataset = {
    name: 'stores',
    columns: [
      { name: 'id', type: 'string', required: true },
      { name: 'name', type: 'string' },
      { name: 'lat', type: 'decimal' },
      { name: 'lng', type: 'decimal' },
      { name: 'hours', type: 'json', paths: ['/mon', '/sun'] },
    ],
    public: { when: { column: 'is_public', equals: 'true' } },
    files: [
      { name: 'stores', key: ['id'], tag: 'stores/1' },
      { name: 'stores-near', key: [{ geo: ['lat', 'lng'], bits: 28 }, 'id'], tag: 'stores-near/1' },
    ],
  };
  return JSON.stringify({ datasets: [change(dataset)] });
}

/** The accepted plans of the document `documentText(change)`: its schema digest is filled in first. */
export async function acceptedPlansOf(change = (d) => d) {
  const { acceptedPlans, parseDatasetDocument, planDataset, schemaDigest } = await import('@foliwake/tabular-core');
  const dataset = parseDatasetDocument(documentText(change)).datasets[0];
  const digest = schemaDigest(dataset, planDataset(dataset));
  const accepted = parseDatasetDocument(documentText((d) => ({ ...change(d), acceptedSchema: digest }))).datasets[0];
  return acceptedPlans(accepted);
}
