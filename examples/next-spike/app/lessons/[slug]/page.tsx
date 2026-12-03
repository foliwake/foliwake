import { Suspense } from 'react';
import { connection } from 'next/server';
import { LessonBody } from '../../../lib/lesson';
export default function Page({ params }: { params: Promise<{ slug: string }> }) {
  return <Suspense fallback={<p>Loading…</p>}><Lesson params={params} /></Suspense>;
}
async function Lesson({ params }: { params: Promise<{ slug: string }> }) {
  await connection(); // per-request (access check in a real app)
  const { slug } = await params;
  return <LessonBody path={`/lessons/${slug}`} cached={true} />;
}
