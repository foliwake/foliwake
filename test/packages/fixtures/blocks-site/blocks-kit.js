// The fixture's shared helper module (a relative static import of blocks.js).
export function emit(root, type, detail) {
  root.dispatchEvent(new CustomEvent(`demo:${type}`, { bubbles: true, detail }));
}
export function keyOf(root, i) {
  return root.dataset.blockKey || `${root.dataset.component}.${i + 1}`;
}
