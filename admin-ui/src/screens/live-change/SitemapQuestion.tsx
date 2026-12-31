// What a rollback does to the sitemap, in its confirmation: the pages that search engines would be told of though live
// keeps them out of the sitemap now. The yes of the dialog covers exactly these (`accept` of the plan).
import type { RollbackChanges } from '../../api/core';
import { sitemapQuestionText } from './sitemap-texts';

import { Alert, AlertDescription } from '@/components/ui/alert';

export function SitemapQuestion({ plan }: { plan: RollbackChanges }) {
  const text = sitemapQuestionText(plan);
  if (text === null) return null;
  return (
    <Alert variant="warning" data-testid="rollback-sitemap">
      <AlertDescription>
        <p>{text.lead}</p>
        {text.paths.length > 0 ? (
          <ul className="max-h-40 overflow-y-auto font-mono text-xs">
            {text.paths.map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
        ) : null}
        {text.rest ? <p>{text.rest}</p> : null}
      </AlertDescription>
    </Alert>
  );
}
