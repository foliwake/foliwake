// Where the focus goes when the dialog of a removal closes and what opened it is gone: to what is left of the source,
// to its row while it is still a source of the site, else to the screen.
const byAttribute = (name: string, source: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[${name}="${CSS.escape(source)}"]`);

export function focusRemoved(source: string) {
  const target = byAttribute('data-removed-name', source) ?? byAttribute('data-open-source', source);
  (target ?? document.querySelector<HTMLElement>('main'))?.focus();
}

/** After the dialog gave the focus back to its opener: only when that did not work. */
export function focusRemovedIfLost(source: string) {
  window.requestAnimationFrame(() => {
    if (document.activeElement === null || document.activeElement === document.body) focusRemoved(source);
  });
}
