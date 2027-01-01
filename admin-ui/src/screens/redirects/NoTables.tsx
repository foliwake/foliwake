// A site without a redirect table: what redirects are for, the lines of site.yaml that name a first table, and the
// guide.
import { FIRST_TABLE, GUIDE_URL } from './words';

import { ICON } from '@/components/icons';
import { codeBlockClass, linkClass, noticeBlockClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

export function GuideLink({ children }: { children: string }) {
  return (
    <a className={cn(linkClass, 'inline-flex items-center gap-1')} href={GUIDE_URL} target="_blank" rel="noreferrer">
      {children}
      <ICON.external className="size-3.5" aria-hidden="true" />
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

export function NoTables() {
  return (
    <section className={cn(noticeBlockClass, 'justify-items-start gap-4 p-6')} data-testid="redirects-empty">
      <div className="grid gap-1">
        <h2 className="text-lg font-semibold">No redirect table yet</h2>
        <p className="text-muted-foreground max-w-prose">
          A redirect sends the old address of a page to its new one. The rows stand in a table in a content source: a
          CSV file or a tab of a Google Sheet, with the columns Source, Destination and Status. A developer names the
          table once in <code>site.yaml</code>:
        </p>
      </div>
      <pre className={cn(codeBlockClass, 'mt-0')}>{FIRST_TABLE}</pre>
      <p className="text-muted-foreground max-w-prose">
        After that authors change the rows in the table, and this screen shows them.
      </p>
      <GuideLink>Keep old addresses working</GuideLink>
    </section>
  );
}
