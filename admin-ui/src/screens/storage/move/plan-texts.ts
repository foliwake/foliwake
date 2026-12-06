// The words of steps 2 and 3 of "Move storage…" that do not need React, from core's plan
// (`sites.moveStoragePlan`): what is copied, the places in a line, what publishing does meanwhile, and
// whether the typed site ID matches. The copy says "files" (an owner's word); core says objects.
import type { MovePlace, MoveStoragePlan } from '../../../api/storage-move-types';
import { KIND_NAME, KIND_TITLE } from '../storage-kind';
import { fileCount, formatBytes } from '../summary-texts';

/** "3,912 files, 2.4 GB"; "at least …" when the listing stopped at its limit. */
export function amountText(plan: Pick<MoveStoragePlan, 'objects' | 'bytes' | 'truncated'>): string {
  const amount = `${fileCount(plan.objects)}, ${formatBytes(plan.bytes)}`;
  return plan.truncated ? `at least ${amount}` : amount;
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** What the copy includes, one item each: live, preview, branch previews, media, code and site releases. */
export function includedItems(includes: MoveStoragePlan['includes']): string[] {
  const items: string[] = [];
  if (includes.live) items.push('Live');
  if (includes.preview) items.push('Preview');
  if (includes.branchPreviews > 0) items.push(count(includes.branchPreviews, 'branch preview', 'branch previews'));
  if (includes.media > 0) items.push(count(includes.media, 'media file', 'media files'));
  if (includes.codeReleases > 0) items.push(count(includes.codeReleases, 'code release', 'code releases'));
  if (includes.releases > 0) items.push(count(includes.releases, 'site release', 'site releases') + ', older ones too');
  return items;
}

/** "Cloudflare R2, bucket foliwake-learn", "This server’s disk, folder /data/…". */
export function placeLine(place: MovePlace): string {
  if (place.bucket) return `${KIND_TITLE[place.kind]}, bucket ${place.bucket}`;
  if (place.folder) return `${KIND_TITLE[place.kind]}, folder ${place.folder}`;
  return KIND_TITLE[place.kind];
}

/** The kind of a place in running text ("this server’s disk", "Cloudflare R2"). */
export function placeName(place: MovePlace): string {
  return KIND_NAME[place.kind];
}

/** What visitors and publishing get while the move runs, with publishing paused or not. */
export function meanwhileText(site: string, pausePublishing: boolean): string {
  if (pausePublishing) {
    return (
      `Visitors are not affected. Previews, publishing, rollbacks, code releases and branch previews of ${site} ` +
      'wait until the move ends or is stopped.'
    );
  }
  return 'Visitors are not affected. Publishing goes on while the files copy and waits a moment at the switch.';
}

/** Whether what the owner typed is the site ID (spaces around it do not count). */
export function typedMatches(typed: string, site: string): boolean {
  return typed.trim() === site;
}
