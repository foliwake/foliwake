// The shape of an `entity-uses/1` record (docs/contracts/structured-content.md §6.2): occurrence ids, reference
// forms, field lists, digests, and child rows that follow their parent. A record that breaks a rule is never
// stored, so two records of one page are equal exactly when their bytes are.
import { FIELD_NAME, KEY, NAME } from './names.js';

/** Uses on one page. */
export const PAGE_USES = 2_000;

/** `<place>:<part>…`: 2 to 4 segments of a-z, 0-9, "_", "-", at most 128 characters. */
export const OCC = /^[a-z0-9_-]{1,64}(:[a-z0-9_-]{1,64}){1,3}$/;

const DIGEST = /^sha256:[0-9a-f]{64}$/;

interface UseShape {
  occ: string;
  as: string;
  scope: string;
  fields: string[];
  took: string;
  via?: string;
}

function referenceProblem(as: string, child: boolean): string | null {
  const colon = as.indexOf(':');
  const collection = as.slice(0, colon);
  const key = as.slice(colon + 1);
  if (colon < 0 || !NAME.test(collection)) return 'a reference is <collection>:<key>';
  if (key === '*') return child ? 'a child row names one entity' : null;
  return KEY.test(key) ? null : 'a key is 1 to 64 of A-Z, a-z, 0-9, ".", "_", "-"';
}

function fieldsProblem(fields: string[], child: boolean): string | null {
  // A link whose display shows nothing but the author's text renders no field; a child row always shows a display.
  if (fields.length === 0 && child) return 'a child row lists the fields it rendered';
  if (new Set(fields).size !== fields.length) return 'a field is listed twice';
  return fields.every((name) => FIELD_NAME.test(name)) ? null : 'a field name is not one';
}

function useProblem(use: UseShape, parent: UseShape | null): string | null {
  if (!OCC.test(use.occ) || use.occ.length > 128) return 'an occurrence id is 2 to 4 segments, 128 characters';
  if (!DIGEST.test(use.took)) return '"took" is sha256:<64 hex>';
  if (typeof use.scope !== 'string') return 'a use names its scope ("" for none)';
  const isChild = use.via !== undefined;
  if (isChild && (parent === null || parent.occ !== use.occ)) return 'a child row follows its parent, with its occ';
  if (isChild && !FIELD_NAME.test(use.via!)) return '"via" names the ref field';
  return referenceProblem(use.as, isChild) ?? fieldsProblem(use.fields, isChild);
}

/** Why a list of uses cannot be a record, or null. */
export function usesRecordProblem(uses: readonly UseShape[]): string | null {
  if (uses.length > PAGE_USES) return `more than ${PAGE_USES} uses on one page`;
  let parent: UseShape | null = null;
  for (const use of uses) {
    const problem = useProblem(use, parent);
    if (problem !== null) return problem;
    if (use.via === undefined) parent = use;
  }
  return null;
}
