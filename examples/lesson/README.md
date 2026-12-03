# Lesson example

A small, invented lesson about caring for houseplants. It shows the `lesson` component: several steps, a question with per-option feedback, and images.

| File | Purpose |
|---|---|
| `content/plant-care.md` | The lesson page (`lesson` component), in Russian |
| `content/about.md` | A second page that stays a draft in the demo |
| `content/images/` | The two lesson images. **Git-ignored**; not tracked |

The images are not part of the repository. The acceptance test `test/acceptance/phase-3g.test.js` generates same-named placeholder PNGs when they are absent. To see real pictures, put PNG files named `watering-can.png` and `bright-window.png` into `content/images/`.

The site runs from the repository root with `--content examples/lesson/content`, so it uses the repository's `components/`, `scripts/` and `styles/` as its code release. Use a separate bucket and state directory; never one that holds real sites.
