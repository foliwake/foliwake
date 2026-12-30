// What a finished preview warns of (blocks shown as text…), one line each: under its result, or alone when there was
// nothing to compare the preview with.
export function JobWarnings({ warnings }: { warnings: readonly string[] }) {
  return warnings.map((warning) => (
    <p key={warning} className="break-words" data-testid="take-result-warning">
      {warning}
    </p>
  ));
}
