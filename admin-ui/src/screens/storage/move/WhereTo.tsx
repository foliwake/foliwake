// Step 1, the choice: this server's disk, Cloudflare R2, AWS S3 or another S3-compatible service. The
// current kind wears a "Now" tag; another bucket of the same kind may be chosen, but this server's disk is
// one place, so it cannot be chosen when the site is already there.
import type { StorageKind } from '../../../api/storage-types';
import { KIND_TITLE } from '../storage-kind';

import { Badge } from '@/components/ui/badge';
import { optionCardClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const KINDS: readonly StorageKind[] = ['local', 'r2', 's3', 'other'];

const DESCRIPTION: Record<StorageKind, string> = {
  local: 'The storage folder on this server. Nothing to set up.',
  r2: 'A bucket in your Cloudflare account.',
  s3: 'A bucket in your AWS account.',
  other: 'Any service that works like S3, such as MinIO or Backblaze B2.',
};

interface WhereToProps {
  siteId: string;
  current: StorageKind;
  picked: StorageKind | null;
  onPick: (kind: StorageKind) => void;
}

function Choice({ kind, current, picked, onPick }: Omit<WhereToProps, 'siteId'> & { kind: StorageKind }) {
  const now = kind === current;
  const disabled = now && kind === 'local';
  return (
    <label
      className={cn(optionCardClass, 'min-h-11', disabled && 'cursor-not-allowed opacity-60 hover:bg-transparent')}
      data-kind={kind}
    >
      <input
        type="radio"
        name="move-kind"
        value={kind}
        className="accent-primary mt-1 size-4 shrink-0"
        checked={picked === kind}
        disabled={disabled}
        onChange={() => onPick(kind)}
      />
      <span className="grid gap-0.5 text-sm">
        <span className="flex flex-wrap items-center gap-2 font-semibold">
          {KIND_TITLE[kind]}
          {now ? <Badge variant="neutral">Now</Badge> : null}
        </span>
        <span className="text-muted-foreground">
          {disabled ? `${DESCRIPTION[kind]} The site is already here.` : DESCRIPTION[kind]}
        </span>
      </span>
    </label>
  );
}

export function WhereTo({ siteId, current, picked, onPick }: WhereToProps) {
  return (
    <fieldset className="grid gap-2" data-testid="move-where">
      <legend className="mb-2 text-sm font-semibold">Where should {siteId}’s releases live?</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {KINDS.map((kind) => (
          <Choice key={kind} kind={kind} current={current} picked={picked} onPick={onPick} />
        ))}
      </div>
    </fieldset>
  );
}
