export async function GET(_req: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  const up = await fetch(`http://127.0.0.1:3918/code/${path.join('/')}`, { cache: 'no-store' });
  return new Response(up.body, { status: up.status, headers: { 'content-type': up.headers.get('content-type') ?? 'application/octet-stream', 'x-content-type-options': 'nosniff' } });
}
