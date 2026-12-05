// Colour tokens of the dashboard (admin-ui/src/index.css, admin-ui/DESIGN.md "The Paired Text Rule"):
// every text token reaches WCAG AA (4.5:1) on every surface it is drawn on, in the light and the dark theme.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

const CSS = readFileSync(new URL('../../admin-ui/src/index.css', import.meta.url), 'utf8');

/** The `--name: #rrggbb` declarations of one block (`:root {` or `.dark {`). */
function tokensOf(selector) {
  const start = CSS.indexOf(`${selector} {`);
  assert.ok(start >= 0, `${selector} block`);
  const block = CSS.slice(start, CSS.indexOf('}', start));
  return Object.fromEntries([...block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})/g)].map(([, name, hex]) => [name, hex]));
}

function luminance(hex) {
  const channel = (i) => parseInt(hex.slice(i, i + 2), 16) / 255;
  const linear = (v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = [1, 3, 5].map((i) => linear(channel(i)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

const SURFACES = ['background', 'card', 'popover', 'muted', 'sidebar'];

/** [text, surface] pairs the screens draw. */
const PAIRS = [
  ...['foreground', 'muted-foreground', 'primary'].flatMap((text) => SURFACES.map((surface) => [text, surface])),
  ['muted-foreground', 'accent'],
  ['primary', 'accent'],
  ['primary-foreground', 'primary'],
  ['secondary-foreground', 'secondary'],
  ['accent-foreground', 'accent'],
  ['destructive-foreground', 'destructive'],
  ['sidebar-foreground', 'sidebar'],
  ['sidebar-accent-foreground', 'sidebar-accent'],
  ['sidebar-accent-foreground', 'card'],
  ['success', 'info-surface'],
  ['warning', 'warning-surface'],
  ['destructive', 'danger-surface'],
  ['mark', 'mark-surface'],
  ['process', 'process-surface'],
  ...['success', 'warning', 'destructive', 'mark', 'process'].map((text) => [text, 'card']),
  ...['info-surface', 'warning-surface', 'danger-surface', 'mark-surface'].map((surface) => ['foreground', surface]),
];

describe('dashboard colour tokens', () => {
  for (const [theme, selector] of [
    ['light', ':root'],
    ['dark', '.dark'],
  ]) {
    test(`${theme}: every text pair is at least 4.5:1`, () => {
      const tokens = tokensOf(selector);
      const failing = PAIRS.filter(([text, surface]) => contrast(tokens[text], tokens[surface]) < 4.5);
      assert.deepEqual(
        failing.map(([text, surface]) => `${text} on ${surface}`),
        [],
      );
    });
  }
});
