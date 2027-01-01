// What a folder rule reaches, as the server counted it among the pages of its release: up to five pairs of an old and a
// new address, the pages that stay, the rows for one address that win, and the left-out rows under it.
import type { Coverage } from '../../api/redirects-types';
import { coverageLines, cutText, reachedText } from './words';

import { codeClass } from '@/lib/classes';

function Paths({ paths }: { paths: readonly string[] }) {
  if (paths.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {paths.map((path) => (
        <code key={path} className={codeClass}>
          {path}
        </code>
      ))}
    </span>
  );
}

function Examples({ examples }: Pick<Coverage, 'examples'>) {
  if (examples.length === 0) return null;
  return (
    <li className="grid gap-1">
      For example:
      <ul className="grid gap-1">
        {examples.map(({ source, destination }) => (
          <li key={source} className="flex flex-wrap items-center gap-1">
            <code className={codeClass}>{source}</code>
            <span aria-hidden="true">→</span>
            <span className="sr-only">{destination === null ? 'is' : 'goes to'}</span>
            {destination === null ? 'gone' : <code className={codeClass}>{destination}</code>}
          </li>
        ))}
      </ul>
    </li>
  );
}

interface CoverageProps {
  coverage: Coverage;
  /** The line that opens the details. */
  title: string;
  /** False where the title says the count already. */
  withCount?: boolean;
}

export function CoverageDetails({ coverage, title, withCount = true }: CoverageProps) {
  const cut = cutText(coverage);
  return (
    <details className="text-xs" data-testid="redirect-coverage">
      <summary className="text-muted-foreground w-fit cursor-pointer font-medium">{title}</summary>
      <ul className="text-muted-foreground mt-1 grid gap-1.5">
        {withCount ? <li>{reachedText(coverage)}</li> : null}
        <Examples examples={coverage.examples} />
        {coverageLines(coverage).map(({ text, paths }) => (
          <li key={text} className="grid gap-1">
            {text}:
            <Paths paths={paths} />
          </li>
        ))}
        {cut === null ? null : <li>{cut}</li>}
      </ul>
    </details>
  );
}
