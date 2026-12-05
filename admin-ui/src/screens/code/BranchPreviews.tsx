// Code › Developers › Branch previews: every pushed branch gets its own preview; live never changes.
import { ICON } from '@/components/icons';
import { linkClass } from '@/lib/classes';

import { when } from '@/lib/time';
import type { CodeRollout } from './use-code-rollout';

type Branches = NonNullable<Extract<NonNullable<CodeRollout['view']>, { available: true }>['branches']>;
type Branch = Extract<Branches, { available: true }>['items'][number];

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

export function BranchPreviews({ rollout }: { rollout: CodeRollout }) {
  const ready = rollout.view?.available ? rollout.view : null;
  return (
    <section className="grid gap-1 border-t pt-4" aria-labelledby="branch-heading" data-testid="branch-previews">
      <h3 id="branch-heading" data-testid="branch-heading">
        Branch previews
      </h3>
      <p className="text-muted-foreground">Every pushed branch gets its own preview; live never changes.</p>
      <BranchList branches={ready?.branches ?? null} />
    </section>
  );
}
