// What `collection check` and `collection show` print: lines for people and the --json result. A problem is printed
// with its code and message, which name files, rows and columns, never a value.
import type { Collection, Model } from '@foliwake/tabular-core';

import type { CollectionInspection, CollectionReport } from '../../collections/inspect.js';

const onOff = (inspection: CollectionInspection): string =>
  inspection.enabled
    ? 'Collections are on for this site: syncs read their tables.'
    : 'Collections are off for this site (no "collections" setting): syncs read no tables.';

function reportLine(report: CollectionReport): string {
  const where = `${report.source}:${report.path}`;
  const { problem } = report;
  if (problem !== null) return `✗ ${report.name} (${where}): ${problem.code}: ${problem.message}`;
  const { version } = report.derived!;
  const record = version.record as { count: number; keyed: boolean };
  const keyed = record.keyed ? 'keyed' : 'keyless';
  return `✓ ${report.name} (${where}, from the ${report.from}): ${record.count} rows, ${keyed}, ${version.id}`;
}

/** The lines of `collection check`. */
export function checkLines(inspection: CollectionInspection): string[] {
  const lines = [onOff(inspection)];
  if (inspection.codeProblem !== null) {
    return [...lines, `✗ ${inspection.codeProblem.code}: ${inspection.codeProblem.message}`];
  }
  if (inspection.collections.length === 0) return [...lines, 'The site code has no collections.'];
  return [...lines, ...inspection.collections.map(reportLine)];
}

function reportJson(report: CollectionReport) {
  const derived = report.derived;
  return {
    name: report.name,
    model: report.model,
    source: report.source,
    path: report.path,
    from: report.from,
    version: derived === null ? null : { id: derived.version.id, record: derived.version.record },
    table: derived?.table ?? null,
    mapping: derived?.mapping ?? null,
    problem: report.problem,
  };
}

/** The --json result of `collection check`. */
export function inspectionJson(inspection: CollectionInspection) {
  return {
    enabled: inspection.enabled,
    codeProblem: inspection.codeProblem,
    collections: inspection.collections.map(reportJson),
  };
}

function columnOf(collection: Collection, name: string): string {
  return Object.hasOwn(collection.fields, name) ? collection.fields[name]! : name;
}

function fieldLines(model: Model, collection: Collection): string[] {
  return model.fields.map((field) => {
    const marks = [field.public ? 'public' : 'private', ...(field.required ? ['required'] : [])];
    const key = field.name === model.key ? ', the key' : '';
    return `  ${field.name}: ${field.type} (${marks.join(', ')}${key}) ← "${columnOf(collection, field.name)}"`;
  });
}

function versionLines(report: CollectionReport): string[] {
  if (report.problem !== null) return [`✗ ${report.problem.code}: ${report.problem.message}`];
  const { version, table, mapping } = report.derived!;
  const record = version.record as Record<string, unknown>;
  return [
    `Version ${version.id} (from the ${report.from})`,
    `  rows ${String(record.count)}, ${record.keyed ? 'keyed' : 'keyless'}`,
    `  rules ${String(record.rules)}`,
    `  mapping ${mapping}`,
    `  table ${table}`,
  ];
}

/** The lines of `collection show`. */
export function showLines(inspection: CollectionInspection, rows: boolean): string[] {
  if (inspection.codeProblem !== null) return checkLines(inspection);
  const report = inspection.collections[0]!;
  const collection = inspection.site!.collections.get(report.name)!;
  const model = inspection.site!.models.get(collection.model)!;
  const lines = [onOff(inspection), `Collection ${report.name}: model ${model.name}, ${report.source}:${report.path}`];
  lines.push('Fields:', ...fieldLines(model, collection), ...versionLines(report));
  if (rows && report.derived)
    lines.push(...(report.derived.version.blobs.rows as unknown[]).map((r) => JSON.stringify(r)));
  return lines;
}

/** The --json result of `collection show`. */
export function showJson(inspection: CollectionInspection, rows: boolean) {
  const result = inspectionJson(inspection);
  const report = inspection.collections[0];
  const shown = rows && report?.derived ? { rows: report.derived.version.blobs.rows } : {};
  return { ...result, ...shown };
}
