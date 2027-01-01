// What stands in place of the panels: a site without a redirect table is told what redirects are for, with the lines
// of site.yaml that name a first table; a site without any release is told that there is nothing to read yet.
import { FIRST_TABLE, GUIDE_URL, NOTHING_YET } from './words';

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

/** No preview and nothing live: whether a table is named cannot be told yet, so it is not said. */
export function NoRelease() {
  return (
    <section className={cn(noticeBlockClass, 'justify-items-start gap-4 p-6')} data-testid="redirects-no-release">
      <div className="grid gap-1">
        <h2 className="text-lg font-semibold">No preview yet</h2>
        <p className="text-muted-foreground max-w-prose">
          {NOTHING_YET} Redirects are read and checked with a preview: build the first preview of the pages, and the
          tables that <code>site.yaml</code> names show up here.
        </p>
      </div>
      <GuideLink>Keep old addresses working</GuideLink>
    </section>
  );
}
