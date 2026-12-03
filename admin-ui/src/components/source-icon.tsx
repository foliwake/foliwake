// A content source's icon by its plugin (icons.ts iconForSource): Drive, Git, a local folder, a CMS, CLI push.
import { iconForSource } from './icons';

import { cn } from '@/lib/utils';

export function SourceIcon({ source, className }: { source: { plugin: string; mode?: string | undefined }; className?: string }) {
  const Icon = iconForSource(source);
  return <Icon aria-hidden="true" className={cn('size-4 shrink-0', className)} />;
}
