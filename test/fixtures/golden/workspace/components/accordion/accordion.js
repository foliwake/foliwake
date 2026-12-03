// Accordion enhancement (content-components.md §8.2).
// Adds one "Expand all" / "Collapse all" button per accordion root. Native
// <details>/<summary> behaviour is kept; nothing authored is removed or hidden.

const LABEL_EXPAND = 'Expand all';
const LABEL_COLLAPSE = 'Collapse all';

export default function init(root) {
  const container = root.querySelector(':scope > [data-field="items"]');
  if (!container) throw new Error('accordion: missing [data-field="items"] container');
  const items = Array.from(container.querySelectorAll(':scope > [data-item]'));
  if (items.length === 0) throw new Error('accordion: [data-field="items"] has no [data-item] children');

  // Build first, attach last.
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'accordion-toggle-all';

  const allOpen = () => items.every((item) => item.open);
  const updateLabel = () => {
    button.textContent = allOpen() ? LABEL_COLLAPSE : LABEL_EXPAND;
  };

  button.addEventListener('click', () => {
    const open = !allOpen();
    for (const item of items) item.open = open;
    updateLabel();
  });
  for (const item of items) item.addEventListener('toggle', updateLabel);
  updateLabel();

  container.before(button);
}
