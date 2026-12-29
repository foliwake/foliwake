// The files of Media that stand on no page, in the address:
// `#/sites/<id>/media[/<itemId>]?pages=none[&folder=…][&kind=…][&tag=…]`.
// All that narrows this list is in it, so Back, a reload and a shared link show the same question.
import { KINDS } from './screens/media/file-kind';
import { pathProblem } from './screens/media/path-name';

export interface NoPageRoute {
  /** '' for every folder. */
  folder: string;
  /** '' for every kind. */
  kind: string;
  /** '' for every tag. */
  tag: string;
}

const TAG_MAX = 100;

/** The list a hash query asks for; null without one. What the server could not take is left out. */
export function parseNoPageQuery(query: string): NoPageRoute | null {
  const params = new URLSearchParams(query);
  if (params.get('pages') !== 'none') return null;
  const folder = params.get('folder') ?? '';
  const kind = params.get('kind') ?? '';
  const tag = (params.get('tag') ?? '').trim();
  return {
    folder: pathProblem(folder) === null ? folder : '',
    kind: Object.hasOwn(KINDS, kind) ? kind : '',
    tag: tag.length <= TAG_MAX ? tag : '',
  };
}

export function noPageQuery({ folder, kind, tag }: NoPageRoute): string {
  const parts = ['pages=none'];
  if (folder !== '') parts.push(`folder=${folder}`);
  if (kind !== '') parts.push(`kind=${kind}`);
  if (tag !== '') parts.push(`tag=${encodeURIComponent(tag)}`);
  return parts.join('&');
}
