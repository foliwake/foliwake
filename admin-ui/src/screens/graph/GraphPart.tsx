// One titled part of the panel of a selected card.
import type { ReactNode } from 'react';

export function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-1.5">
      <h3>{title}</h3>
      {children}
    </section>
  );
}
