import Link from 'next/link';
import { readEnvelopeCached } from 'spike-pkg/server';
import { Embed } from 'spike-pkg/client';
export async function LessonBody({ path, cached }: { path: string; cached: boolean }) {
  const env = cached ? await readEnvelopeCached(path) : await (async () => {
    const res = await fetch(`http://127.0.0.1:3918${path}.plain.html`, { cache: 'no-store' });
    return { html: await res.text(), codeRelease: res.headers.get('x-code-release'), readAt: Date.now() };
  })();
  return <section>
    <p id="read-at">{env.readAt}</p>
    <Embed html={env.html} blocksUrl={`/foliwake-code/${env.codeRelease}/scripts/blocks.js`} />
    <Link href="/lessons/b" id="nav-b">to b</Link> <Link href="/lessons/a" id="nav-a">to a</Link> <Link href="/" id="nav-home">home</Link>
  </section>;
}
