// The problems of a sync for authors (src/shared/problems.ts): each diagnostic of the attempt with its
// file as the source shows it, the page it is as far as the source's path mapping rules tell (title,
// language, address), and a plain text. Every diagnostic becomes a problem; none is dropped.
import { type Problem, problemOf } from '../shared/problems.js';
import type { SourceConfig } from './config.js';
import { type CompiledRule, compileRules, mapDocument } from './mappings.js';
import type { SourceDiagnostic } from './plugin-api.js';

type Rules = Pick<SourceConfig, 'id' | 'mappings'>;

function compiledOrNone(source: Rules): CompiledRule[] {
  try {
    return compileRules(source.mappings);
  } catch {
    return []; // a source's rules were checked when it was configured; without them, no page facts
  }
}

/**
 * The file names the rules expect, as an author would write them: the trailing segments of each page
 * rule's `match` that are plain names (a `{x:a|b}` list shows its first value): `lesson/ru.md`, `questions.md`.
 */
export function expectedFileNames(source: Rules): string[] {
  const names = new Set<string>();
  for (const rule of source.mappings ?? []) {
    if (rule.ignore) continue;
    const segments = rule.match.split('/');
    const tail: string[] = [];
    for (let index = segments.length - 1; index >= 0; index -= 1) {
      const segment = segments[index];
      if (segment.includes('{*}') || segment.includes('{**}') || segment.includes('[') || (tail.length > 0 && segment.includes('{'))) break;
      tail.unshift(segment.replace(/\{[^{}:]+:([^{}|]+)[^{}]*\}/g, '$1'));
    }
    if (tail.length) names.add(tail.join('/'));
  }
  return [...names];
}

function fileOf(d: SourceDiagnostic): { file: string | null; line: number | null } {
  const origin = d.origin;
  if (origin?.kind === 'file') return { file: origin.file, line: origin.line > 0 ? origin.line : null };
  if (origin?.kind === 'element') return { file: origin.document, line: null };
  return { file: null, line: null };
}

/** The problems of a sync attempt's diagnostics, in their order. */
export function syncProblems(diagnostics: readonly SourceDiagnostic[], source: Rules): Problem[] {
  const rules = compiledOrNone(source);
  let expected: string[] | null = null;
  return diagnostics.map((d) => {
    const { file, line } = fileOf(d);
    const mapping = file !== null && rules.length > 0 ? mapDocument(rules, file, source.id) : null;
    const page = mapping?.kind === 'page' ? { title: mapping.values.title ?? null, lang: mapping.values.lang ?? null, path: mapping.values.path ?? null } : null;
    if (d.code === 'SOURCE_PATH_UNMAPPED') expected ??= expectedFileNames(source);
    return problemOf(
      { code: d.code, severity: d.severity, source: d.source, file, line, message: d.message, fix: d.fix, page },
      d.code === 'SOURCE_PATH_UNMAPPED' ? { expectedFiles: expected ?? [] } : {},
    );
  });
}
