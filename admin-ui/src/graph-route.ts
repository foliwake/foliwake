// The storage graph in the address:
// `#/sites/<id>/pages?graph=<pageId>,<pageId>[&channel=preview][&at=sr_…][&diff=1]`.
// Everything the graph shows is in it, so Back, a reload and a shared link open the same graph.
import { type GraphChannel, MAX_GRAPH_PAGES } from './api/storage-graph-types';

export interface GraphRoute {
  pages: string[];
  channel: GraphChannel;
  /** A release of the live history; null: the current one. */
  at: string | null;
  diff: boolean;
}

const PAGE_ID = /^(?=.{1,64}$)[a-z0-9]+(-[a-z0-9]+)*$/;
const RELEASE = /^sr_[0-9a-f]{32}$/;

/** The graph a hash query asks for; null without one, or when it names no page. */
export function parseGraphQuery(query: string): GraphRoute | null {
  const params = new URLSearchParams(query);
  const named = (params.get('graph') ?? '').split(',').filter((id) => PAGE_ID.test(id));
  const pages = [...new Set(named)].slice(0, MAX_GRAPH_PAGES);
  if (pages.length === 0) return null;
  const channel = params.get('channel') === 'preview' ? 'preview' : 'live';
  const at = params.get('at') ?? '';
  const release = channel === 'live' && RELEASE.test(at) ? at : null;
  return { pages, channel, at: release, diff: params.get('diff') === '1' };
}

export function graphQuery({ pages, channel, at, diff }: GraphRoute): string {
  const parts = [`graph=${pages.join(',')}`];
  if (channel === 'preview') parts.push('channel=preview');
  if (at !== null) parts.push(`at=${at}`);
  if (diff) parts.push('diff=1');
  return parts.join('&');
}
