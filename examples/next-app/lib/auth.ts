// Demo "author" check: a cookie set by /author?token=… that equals EXAMPLE_AUTHOR_TOKEN. A real app uses its
// own sign-in (Clerk, Auth.js, …) here; only the shape matters: a function of the request that says yes or no.
import { cookies } from 'next/headers';

const COOKIE = 'example-author';

function expected(): string | null {
  const token = process.env.EXAMPLE_AUTHOR_TOKEN;
  return token && token.length >= 16 ? token : null;
}

/** For route handlers (code and media proxies). */
export function isAuthor(request: Request): boolean {
  const token = expected();
  if (!token) return false;
  const cookie = request.headers.get('cookie') ?? '';
  return cookie.split(/;\s*/).some((part) => part === `${COOKIE}=${token}`);
}

/** For server components (preview pages). */
export async function isAuthorPage(): Promise<boolean> {
  const token = expected();
  return token !== null && (await cookies()).get(COOKIE)?.value === token;
}

export const AUTHOR_COOKIE = COOKIE;
export { expected as authorToken };
