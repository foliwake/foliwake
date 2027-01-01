// The confirmation of taking one page off live (Pages, the page drawer): which page, where, and the
// guard (the live version the screen showed; refused when live is another one by then, as for the
// CLI). A shared part (the header or footer of every page) is not an ordinary page: taking it off live
// removes it from every page, so the dialog says so and asks for that to be acknowledged first.
import { useState } from 'react';

import type { ReleasePage } from '../../api/types';
import { pageName } from '../pages/status';
import { plural } from '../shared';
import { NOT_FOUND, TAKE_OFFLINE } from './texts';

import { ICON } from '@/components/icons';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { monoClass } from '@/lib/classes';

type Shared = NonNullable<ReleasePage['shared']>;

/** What taking a shared part off live does: every live page loses it. */
export function sharedRemovalText(part: Shared): string {
  const pages = part.pages === 1 ? 'the 1 live page that shows it' : `all ${plural(part.pages, 'live page')}`;
  return `This is the ${part.slot} of every page. Taking it off live removes the ${part.slot} from ${pages}, until a ${part.slot} is published again.`;
}

/** What becomes of the other pages, by whether it is the last one. */
const OTHER_PAGES: Record<string, string> = {
  true: '',
  false: 'Other pages stay as they are; links to this page from them stop working.',
  null: 'Whether other pages are live is not known: without any, the site goes offline.',
};

export function UnpublishDialog({
  page,
  liveHost,
  expectLive,
  isLast,
  onClose,
  onConfirm,
}: {
  page: ReleasePage;
  liveHost: string;
  /** The live version the screen showed. */
  expectLive: string;
  /** It is the only page of live, so that without it the site is offline; null: not known. */
  isLast: boolean | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const [understood, setUnderstood] = useState(false);
  const shared = page.shared ?? null;
  const path = page.livePath ?? page.path;
  const question = shared ? `Take the ${shared.slot} off live?` : `Take “${pageName(page)}” off live?`;
  const button = shared ? `Remove the ${shared.slot} from every page` : 'Take off live';
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl" data-testid="unpublish-dialog" initialFocus="[data-cancel]">
        <DialogHeader>
          <DialogTitle>{isLast ? `${TAKE_OFFLINE}?` : question}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-3 text-sm">
          {isLast ? (
            <p data-testid="unpublish-last">
              “{pageName(page)}” is the only live page. Without it, {NOT_FOUND}
            </p>
          ) : shared ? (
            <SharedWarning part={shared} understood={understood} setUnderstood={setUnderstood} />
          ) : (
            <p data-testid="unpublish-what">
              <span className={monoClass}>{path}</span> stops answering on {liveHost}: visitors get “not found”. The
              preview and the page’s source are not changed, so publishing it again brings it back.
            </p>
          )}
          <p className="text-muted-foreground text-xs" data-testid="unpublish-guard">
            {OTHER_PAGES[String(isLast)]} This makes a new version; the current one stays in History. If live changes
            before you confirm, nothing is changed.
          </p>
          <details className="text-xs" data-testid="unpublish-technical">
            <summary className="text-muted-foreground hover:text-foreground w-fit cursor-pointer">
              Technical details
            </summary>
            <p className="mt-1">
              The same as{' '}
              <span className={monoClass}>
                foliwake page unpublish {page.pageId} --expect {expectLive}
              </span>
              .
            </p>
          </details>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" data-cancel onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={Boolean(shared) && !isLast && !understood}
            data-testid="unpublish-confirm"
            onClick={onConfirm}
          >
            <ICON.danger aria-hidden="true" />
            {isLast ? TAKE_OFFLINE : button}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SharedWarning({
  part,
  understood,
  setUnderstood,
}: {
  part: Shared;
  understood: boolean;
  setUnderstood: (on: boolean) => void;
}) {
  return (
    <Alert variant="warning" data-testid="unpublish-shared">
      <AlertDescription>
        <p>{sharedRemovalText(part)}</p>
        <label className="flex items-center gap-2">
          <Checkbox
            checked={understood}
            onChange={(e) => setUnderstood(e.target.checked)}
            data-testid="unpublish-understood"
          />
          I understand: the {part.slot} disappears from every live page.
        </label>
      </AlertDescription>
    </Alert>
  );
}
