import { Suspense } from 'react';
import { FoliwakeServerPage } from '@foliwake/next';
import { PageView } from '../../../components/page-view';
import { appLink, toPagePath } from '../../../lib/paths';

type Params = Promise<{ path?: string[] }>;

export default function Page({ params }: { params: Params }) {
  // Explicit boundary: the page is read per request (cached envelope), the shell around it is static.
  return <Suspense fallback={<p>Loading…</p>}><LivePage params={params} /></Suspense>;
}

async function LivePage({ params }: { params: Params }) {
  const { path } = await params;
  return (
    <FoliwakeServerPage
      path={toPagePath(path)}
      channel="live"
      prepare={{ rewriteLink: appLink('/pages') }}
      render={(page) => <PageView page={page} />}
    />
  );
}
