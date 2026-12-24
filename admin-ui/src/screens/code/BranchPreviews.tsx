// Code › Developers › Branch previews: every pushed branch gets its own preview; live never changes.
// Read on their own (up to three store reads per branch), each time the Developers section opens: the Live and
// Next release stations never wait for them, and polling the rollout does not read them again.
import { useEffect, useState } from 'react';

import { useApp } from '../../app-context';
import type { CodeRolloutBranches } from '../../api/types';

import { ICON } from '@/components/icons';
import { linkClass } from '@/lib/classes';

import { when } from '@/lib/time';

type Branches = CodeRolloutBranches;
type Branch = Extract<Branches, { available: true }>['items'][number];

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The branch previews, read when `open` turns true; null until the first answer. */
function useBranchPreviews(siteId: string, open: boolean): Branches | null {
  const app = useApp();
  const [branches, setBranches] = useState<Branches | null>(null);
  useEffect(() => {
    if (!open) return undefined;
    let current = true;
    const answer = (next: Branches) => {
      if (current) setBranches(next);
    };
    const failed = (error: unknown) => answer({ available: false, reason: reasonOf(error) });
    app.api.codeRolloutBranches(siteId).then(answer, failed);
    return () => {
      current = false;
    };
  }, [app.api, siteId, open]);
  return branches;
}

function BranchRow({ branch }: { branch: Branch }) {
  const name = <span className="font-mono text-sm">{branch.branch}</span>;
  return (
    <li data-branch={branch.branch} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
      {branch.url ? (
        <a
          className={`${linkClass} inline-flex min-h-6 items-center gap-1`}
          href={branch.url}
          target="_blank"
          rel="noreferrer"
        >
          {name}
          <ICON.external className="size-3.5 shrink-0" aria-hidden="true" />
        </a>
      ) : (
        name
      )}
      <span className="text-muted-foreground text-xs">{when(branch.updatedAt)}</span>
    </li>
  );
}

function BranchList({ branches }: { branches: Branches | null }) {
  if (!branches) return <p className="text-muted-foreground">Not read yet.</p>;
  if (!branches.available) {
    return (
      <p className="text-muted-foreground" data-testid="branches-unavailable">
        Not read: {branches.reason}
      </p>
    );
  }
  if (branches.items.length === 0) {
    return (
      <p className="text-muted-foreground" data-testid="branches-none">
        No branch previews yet.
      </p>
    );
  }
  return (
    <ul className="divide-y">
      {branches.items.map((b) => (
        <BranchRow key={b.branch} branch={b} />
      ))}
    </ul>
  );
}

export function BranchPreviews({ siteId, open }: { siteId: string; open: boolean }) {
  const branches = useBranchPreviews(siteId, open);
  return (
    <section className="grid gap-1 border-t pt-4" aria-labelledby="branch-heading" data-testid="branch-previews">
      <h3 id="branch-heading" data-testid="branch-heading">
        Branch previews
      </h3>
      <p className="text-muted-foreground">Every pushed branch gets its own preview; live never changes.</p>
      <BranchList branches={branches} />
    </section>
  );
}
