import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { FoliwakeServerPage } from '@foliwake/next';
import { PageView } from '../../../components/page-view';
import { isAuthorPage } from '../../../lib/auth';
import { appLink, toPagePath } from '../../../lib/paths';

type Params = Promise<{ path?: string[] }>;
export const metadata = { robots: { index: false, follow: false } };

export default function Preview({ params }: { params: Params }) {
  return <Suspense fallback={null}><PreviewPage params={params} /></Suspense>;
}

async function PreviewPage({ params }: { params: Params }) {
  if (!(await isAuthorPage())) notFound(); // authors only; never cached
  const { path } = await params;
  return (
    <>
      <p role="note">Preview: not published yet.</p>
      <FoliwakeServerPage path={toPagePath(path)} channel="preview" prepare={{ rewriteLink: appLink('/preview') }} render={(page) => <PageView page={page} />} />
    </>
  );
}
