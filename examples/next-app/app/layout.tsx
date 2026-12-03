import type { ReactNode } from 'react';
import Link from 'next/link';
import './globals.css';

export const metadata = { title: 'Foliwake in Next' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="shell">
          <strong>My app</strong>
          <nav>
            <Link href="/">Home</Link> <Link href="/pages/questions">Questions</Link> <Link href="/pages/help">Help</Link>
          </nav>
        </header>
        <main className="shell">{children}</main>
      </body>
    </html>
  );
}
