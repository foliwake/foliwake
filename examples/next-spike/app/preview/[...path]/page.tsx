import { Suspense } from 'react';
import { connection } from 'next/server';
import { LessonBody } from '../../../lib/lesson';
export default function Page({ params }: { params: Promise<{ path: string[] }> }) {
  return <Suspense fallback={null}><Preview params={params} /></Suspense>;
}
async function Preview({ params }: { params: Promise<{ path: string[] }> }) {
  await connection();
  const { path } = await params;
  return <LessonBody path={`/${path.join('/')}`} cached={false} />;
}
