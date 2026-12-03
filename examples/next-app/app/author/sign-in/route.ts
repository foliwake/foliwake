import { AUTHOR_COOKIE, authorToken } from '../../../lib/auth';

export async function POST(request: Request) {
  const token = authorToken();
  const given = (await request.formData()).get('token');
  if (!token || given !== token) return new Response('Not signed in', { status: 403 });
  return new Response(null, {
    status: 303,
    headers: { Location: '/', 'Set-Cookie': `${AUTHOR_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`, 'Cache-Control': 'no-store' },
  });
}
