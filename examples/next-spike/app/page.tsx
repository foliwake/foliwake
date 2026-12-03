import Link from 'next/link';
export default function Home() { return <main><h1>Home</h1><Link href="/lessons/a" id="to-a">Lesson a</Link> <Link href="/lessons/b" id="to-b">Lesson b</Link> <Link href="/preview/lessons/a" id="to-preview">Preview</Link></main>; }
