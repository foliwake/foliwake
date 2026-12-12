// Bold and italic as the reader sees them: a text run's own textStyle field when it is set, else the paragraph's
// named style, else off (see resolveMarks for how a mark of the whole paragraph is treated). Pure: no I/O.

const MARKS = ['bold', 'italic'] as const;

export interface Marks {
  bold: boolean;
  italic: boolean;
}

/** A run's own fields (unset: undefined). */
export interface RawMarks {
  bold?: boolean | undefined;
  italic?: boolean | undefined;
  blank: boolean;
}

/**
 * The marks the paragraph's named style gives its text: documents.get `namedStyles` (NORMAL_TEXT, then the
 * paragraph's own style over it, as Google resolves it). Google leaves a run's field unset when it equals the
 * named style's (on 2026-11-21 it normalised an explicit `bold: true` inside a bold Heading 3 away), so
 * reading the run alone loses marks.
 * @param tab the document tab (or a document read without tabs): its `namedStyles`
 */
export function inheritedMarks(tab: any, paragraph: any): Marks {
  const styles = Array.isArray(tab?.namedStyles?.styles) ? tab.namedStyles.styles : [];
  const textStyleOf = (type: string) => styles.find((s: any) => s?.namedStyleType === type)?.textStyle ?? {};
  const type = paragraph?.paragraphStyle?.namedStyleType ?? 'NORMAL_TEXT';
  const style = { ...textStyleOf('NORMAL_TEXT'), ...textStyleOf(type) };
  return { bold: style.bold === true, italic: style.italic === true };
}

/**
 * A run's own mark fields (true, false, or unset).
 * @param style the run's textStyle
 */
export const rawMarks = (style: any, text: string): RawMarks => ({
  bold: typeof style?.bold === 'boolean' ? style.bold : undefined,
  italic: typeof style?.italic === 'boolean' ? style.italic : undefined,
  blank: text.trim() === '',
});

/**
 * The marks of each run of one paragraph, resolved against what its named style gives. A mark the named
 * style gives the whole paragraph is the paragraph's look, not an inline mark: when every run with text has
 * it on and the named style has it on, no run gets it (a bold-by-style heading is never one big <strong>).
 * Otherwise every run where it is on gets it (`<strong>` for the bold word of that heading). Paragraphs whose
 * named style has neither mark read as before: only an explicit `true` is a mark.
 */
export function resolveMarks(runs: RawMarks[], inherited: Marks): Marks[] {
  const resolved = runs.map(() => ({ bold: false, italic: false }));
  for (const mark of MARKS) {
    const on = runs.map((run) => run[mark] ?? inherited[mark]);
    const wholeParagraph = inherited[mark] && runs.every((run, i) => run.blank || on[i]);
    on.forEach((value, i) => {
      (resolved[i] as Marks)[mark] = value && !wholeParagraph;
    });
  }
  return resolved;
}
