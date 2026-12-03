// Writes the HTML compatibility golden of the content generator
// (test/fixtures/compat-e7cd995-html/golden.json, test/compat/html-golden.test.js):
// every page body, its components and its diagnostics (code, severity,
// position, component, field) for every content fixture of this repository
// plus a few inline pages, and the sanitizer allow-list, as rendered by the
// engine at <engine-root> (its built dist/).
//
// Recorded from e7cd995 (the base of the fence-form question change):
//   git archive e7cd995 | tar -x -C <dir>; ln -s <repo>/node_modules <dir>/node_modules
//   (cd <dir> && node tools/build.mjs)
//   node tools/compat/make-html-golden.mjs <dir> test/fixtures/compat-e7cd995-html/golden.json
// The test runs the same collection against this checkout's dist/ and compares.
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Inline pages (front matter lines after id/path/title, body). Every one is
 * valid input for both engines; none uses the fence `question` or a Georgian
 * `:::question`, whose results changed deliberately (asserted separately).
 */
export const INLINE_PAGES = Object.freeze({
  'question-no-lang.md': [[ 'authoring: blocks-v1'], ':::question\n\n## Which one?\n\n- [ ] Wrong\n- [x] Right\n\n> Because.\n\n:::'],
  'question-ru-setup.md': [['lang: ru', 'authoring: blocks-v1'], ':::question\n\n## Что делать?\n\nСитуация.\n\n- [x] Стоять\n- [ ] Ехать\n- [ ] «Ждать» — (50 %)\n\n> Потому что.\n\n:::'],
  'question-de.md': [['lang: de', 'authoring: blocks-v1'], ':::question\n\n## Q?\n\n- [ ] a\n- [x] b\n\n> Because.\n\n:::'],
  'question-two-correct.md': [['lang: en', 'authoring: blocks-v1'], ':::question\n\n## Q?\n\n- [x] a\n- [x] b\n\n> Because.\n\n:::'],
  'fence-unknown.md': [[], '```component\nname: questoin\nprompt: "x"\n```'],
  'fence-hero.md': [[], '```component\nname: hero\ntitle: "<b>Hi</b> & bye"\ndescription: "a \\"quoted\\" text"\n```'],
  'fence-accordion.md': [[], '```component\nname: accordion\ntitle: Questions\nitems:\n  - title: One?\n    answer: Yes.\n  - title: Two?\n    answer: "No: <script>alert(1)</script>"\n```'],
  'lesson-inline.md': [['lang: ru'], '```component\nname: lesson\nlessonId: L1\nsteps:\n  - id: S1\n    title: Step\n    body: |\n      Text *em*.\n    question:\n      id: q1\n      prompt: Which?\n      options:\n        - id: a\n          text: A\n          feedback: Why A.\n        - id: b\n          text: B\n      correct: b\n      feedback: Shared.\n```'],
});

async function exists(p) {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

const position = (d) => ({ code: d.code, severity: d.severity, line: d.line, column: d.column, component: d.component, field: d.field });

function pages(site) {
  return Object.fromEntries(
    [...site.pages].sort((a, b) => a.source.localeCompare(b.source)).map((p) => [p.source, { body: p.body, components: p.components, diagnostics: p.diagnostics.map(position) }]),
  );
}

// The sanitizer schema as JSON (RegExps as {re}).
export function serializeSchema(schema) {
  return JSON.parse(JSON.stringify(schema, (key, value) => (value instanceof RegExp ? { re: value.source } : value)));
}

/**
 * The golden of the engine whose built dist/ is at `engineRoot`. Rendered with `imageLoading: 'eager'`
 * (site setting `media.loading`, 2026-11-12), which writes no loading attributes: the bytes of the
 * older engine. Engines older than that option ignore it. The default `lazy` is tested on its own
 * (test/content/image-loading.test.js).
 */
export async function collect(engineRoot) {
  const content = await import(pathToFileURL(path.join(engineRoot, 'dist/content/index.js')).href);
  const render = await import(pathToFileURL(path.join(engineRoot, 'dist/content/render.js')).href);
  const fixtures = {};
  const base = path.join(REPO, 'test/fixtures/content');
  for (const name of (await readdir(base)).sort()) {
    const cwd = path.join(base, name);
    if (!(await exists(path.join(cwd, 'content')))) continue;
    fixtures[name] = pages(await content.buildSite({ cwd, imageLoading: 'eager' }));
  }
  fixtures['(repository content/)'] = pages(await content.buildSite({ cwd: REPO, imageLoading: 'eager' }));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-html-golden-'));
  try {
    await mkdir(path.join(dir, 'content'), { recursive: true });
    for (const [file, [front, body]] of Object.entries(INLINE_PAGES)) {
      const id = file.replace(/\.md$/, '');
      await writeFile(path.join(dir, 'content', file), ['---', `id: ${id}`, `path: /${id}`, `title: ${id}`, ...front, '---', `# ${id}`, '', body, ''].join('\n'));
    }
    fixtures['(inline)'] = pages(await content.buildSite({ cwd: dir, imageLoading: 'eager' }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return { htmlContract: content.HTML_CONTRACT ?? 1, sanitizer: serializeSchema(render.SANITIZE_SCHEMA), fixtures };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [engineRoot, out] = process.argv.slice(2);
  if (!engineRoot || !out) {
    console.error('usage: node tools/compat/make-html-golden.mjs <engine-root> <out.json>');
    process.exit(2);
  }
  const golden = await collect(path.resolve(engineRoot));
  await mkdir(path.dirname(path.resolve(out)), { recursive: true });
  await writeFile(path.resolve(out), `${JSON.stringify({ recordedFrom: 'e7cd995', ...golden }, null, 1)}\n`);
  console.log(`wrote ${out}: ${Object.values(golden.fixtures).reduce((n, f) => n + Object.keys(f).length, 0)} pages`);
}
