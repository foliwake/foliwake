// The comparison of two engine snapshots (collect.mjs): every difference, each a record
// { site, kind, key, change, code?, before?, after? }. Kinds:
//   site                 a site compiled by one engine only
//   page                 a page compiled by one engine only (key: its source path)
//   page.body            body HTML, byte for byte
//   page.diagnostics     one diagnostic added or removed (code, place, message, fix, …)
//   page.result          the rest of the page result (id, path, components, signatures used, media, …)
//   site.diagnostics     the site's own diagnostics (descriptor, definitions, examples, …)
//   examples             a block's rendered examples
//   blocks.pack-digest   the pack digest
//   blocks.signature     a block signature (key: the block)
//   blocks.json          the definitions a code release stores as blocks.json (key: the block)
//   release.problems     a reason the code release is refused
//   release.record       an entry of the code release record (key: `files/<path>` or the record key)
//   release.id           the code release ID while the record is otherwise identical
//   fields               readFields of the block roots of a page or example (key: page source or example)
// The kit's digest in the record, and the release ID that follows from it, are expected to change with the
// kit (container-blocks §6.1): they are returned as `excepted`, not as differences.
import { canonical, excerpt, keyedDiff, listDiff } from './diff.mjs';

/** Record files that may change with the engine: its block kit. */
export const EXCEPTED_RECORD_FILES = Object.freeze(['_foliwake/block-kit.js']);

function comparePages(add, before, after) {
  keyedDiff(before, after, {
    missing: (key, change) => add({ kind: 'page', key, change }),
    same: (key, a, b) => {
      if (a.body !== b.body) add({ kind: 'page.body', key, change: 'changed', ...excerpt(a.body, b.body) });
      listDiff(a.diagnostics, b.diagnostics, (change, value) =>
        add({ kind: 'page.diagnostics', key, change, code: value.code, value }),
      );
      if (canonical(a.result) !== canonical(b.result)) {
        add({ kind: 'page.result', key, change: 'changed', before: a.result, after: b.result });
      }
    },
  });
}

function compareDiagnostics(add, before, after) {
  listDiff(before, after, (change, value) =>
    add({ kind: 'site.diagnostics', key: value.file ?? '', change, code: value.code, value }),
  );
}

/** Two keyed maps of JSON values: one difference per added, removed or changed key. */
function compareValues(add, kind, before, after) {
  keyedDiff(before ?? {}, after ?? {}, {
    missing: (key, change) => add({ kind, key, change }),
    same: (key, a, b) => {
      if (canonical(a) !== canonical(b)) add({ kind, key, change: 'changed', before: a, after: b });
    },
  });
}

function compareBlocks(add, before, after) {
  if (before.packDigest !== after.packDigest) {
    add({ kind: 'blocks.pack-digest', key: '', change: 'changed', before: before.packDigest, after: after.packDigest });
  }
  compareValues(add, 'blocks.signature', before.signatures, after.signatures);
  compareValues(add, 'blocks.json', before.blocksJson, after.blocksJson);
}

const examplesByBlock = (examples) => Object.fromEntries(examples.map((block) => [block.name, block]));

function recordEntries(record) {
  if (record === null) return {};
  const { files, ...rest } = record;
  const entries = { ...rest };
  for (const [file, digest] of Object.entries(files ?? {})) entries[`files/${file}`] = digest;
  return entries;
}

const isExceptedEntry = (key) => EXCEPTED_RECORD_FILES.some((file) => key === `files/${file}`);

function compareRelease(add, except, before, after) {
  listDiff(before.problems, after.problems, (change, value) =>
    add({ kind: 'release.problems', key: '', change, value }),
  );
  const record = { excepted: [], other: [] };
  const sort = (difference) => (isExceptedEntry(difference.key) ? record.excepted : record.other).push(difference);
  compareValues(sort, 'release.record', recordEntries(before.record), recordEntries(after.record));
  record.other.forEach(add);
  record.excepted.forEach(except);
  if (before.id === after.id || record.other.length > 0) return;
  const difference = { kind: 'release.id', key: '', change: 'changed', before: before.id, after: after.id };
  if (record.excepted.length > 0) except(difference);
  else add(difference);
}

function compareSite(add, except, before, after) {
  comparePages(add, before.pages, after.pages);
  compareDiagnostics(add, before.diagnostics, after.diagnostics);
  compareValues(add, 'examples', examplesByBlock(before.examples), examplesByBlock(after.examples));
  compareBlocks(add, before.blocks, after.blocks);
  compareRelease(add, except, before.release, after.release);
  compareValues(add, 'fields', before.fields, after.fields);
}

/** Every difference between two snapshots, and the expected kit changes apart. */
export function compareSnapshots(before, after) {
  const differences = [];
  const excepted = [];
  keyedDiff(before.sites, after.sites, {
    missing: (site, change) => differences.push({ site, kind: 'site', key: site, change }),
    same: (site, a, b) => {
      const add = (difference) => differences.push({ site, ...difference });
      const except = (difference) => excepted.push({ site, ...difference });
      compareSite(add, except, a, b);
    },
  });
  return { differences, excepted };
}
