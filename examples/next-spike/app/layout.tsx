export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html lang="en"><body><nav><a href="/">home</a> <a href="/lessons/a">a</a></nav>{children}</body></html>;
}
