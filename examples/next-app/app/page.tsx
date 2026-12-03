import Link from 'next/link';

export default function Home() {
  return (
    <>
      <h1>An app that shows Foliwake pages</h1>
      <ul>
        <li><Link href="/pages" id="to-home-page">The site's home page</Link></li>
        <li><Link href="/pages/questions" id="to-questions">Questions (accordion block)</Link></li>
        <li><Link href="/pages/help" id="to-help">Help</Link></li>
        <li><Link href="/preview/questions" id="to-preview" prefetch={false}>Preview of Questions (authors only)</Link></li>
      </ul>
    </>
  );
}
