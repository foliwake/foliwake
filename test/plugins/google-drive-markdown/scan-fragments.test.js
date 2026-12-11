// The Drive secret scan reads a page's fragments in ANY order (readerView + assembledFrom):
// generated engine text, context-sensitive marker removal and the fail-closed work budget.
import '../../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assembledFrom } from '../../../plugins/google-drive-markdown/dist/lib/leaks.js';
import { GENERATED_TEXT, readerView } from '../../../plugins/google-drive-markdown/dist/lib/reader-view.js';
import { LESSON_TEXT, QUESTION_TEXT } from '../../../dist/content/render.js';

test('assembledFrom: inside one fragment, or end + whole fragments + start, in any order; never from pieces that do not join', () => {
  assert.equal(assembledFrom('abcdef', ['xxabcdefyy']), true);
  assert.equal(assembledFrom('abcdef', ['ef', 'zzab', 'cd']), true, 'end of one, a whole one, start of one');
  assert.equal(assembledFrom('abcdef', ['zzabc', 'defzz']), true);
  assert.equal(assembledFrom('abcdef', ['ab', 'cd', 'ef']), true, 'whole fragments only');
  assert.equal(assembledFrom('abcdef', ['zzab', 'xcdx', 'efzz']), false, 'a middle piece must be a whole fragment');
  assert.equal(assembledFrom('abcdef', ['abcde', 'xf']), false);
  assert.equal(assembledFrom('', ['abc']), false);
});

test('assembledFrom fails closed when the work budget runs out', () => {
  assert.equal(assembledFrom('abcdef', ['nothing', 'here'], { work: 10 }), true);
  assert.equal(assembledFrom('abcdef', ['nothing', 'here'], { work: 1000 }), false);
});

test('assembledFrom charges every comparison: many short pieces of a long secret exhaust the budget (fail closed) instead of running on', () => {
  const pieces = Array.from({ length: 1000 }, (_, i) => 'a'.repeat(i + 1));
  const started = performance.now();
  assert.equal(assembledFrom(`${'a'.repeat(10_000)}b`, pieces, { work: 20_000_000 }), true);
  assert.ok(performance.now() - started < 5000, 'bounded');
});

test('readerView stays linear on long runs of spaces and unclosed HTML comments (no backtracking patterns)', () => {
  const started = performance.now();
  readerView(`\`\`\`\n${' '.repeat(200_000)}!\n\`\`\``);
  readerView(`<div>${'<!--'.repeat(50_000)}</div>`);
  assert.ok(performance.now() - started < 1000, `${performance.now() - started} ms`);
});

test('text the engine generates joins authored text (a question summary after the last option)', () => {
  const view = readerView('q9Z8y7X6w5V4u3T2');
  assert.equal(assembledFrom('q9Z8y7X6w5V4u3T2Answer', view.fragments), true);
  assert.equal(assembledFrom('q9Z8y7X6w5V4u3T2Верный', view.fragments), true);
});

test('markers are removed where the engine removes them, and kept where it keeps them', () => {
  // A heading keeps a literal [x] in its text and loses only its {#id} suffix.
  assert.equal(assembledFrom('abc[x]defGHIJK', readerView('## abc [x] def {#id}\n\nGHIJK').fragments), true);
  // An answer loses its task marker and its ID suffix.
  assert.equal(assembledFrom('ABCDEFabcdef', readerView(':::question\n\n- [x] ABCDEF {#one}\n- [ ] abcdef {#two}\n\n:::').fragments), true);
});

test('GENERATED_TEXT is every text the engine generates (src/content/render.ts)', () => {
  const engine = new Set([...Object.values(QUESTION_TEXT).flatMap((t) => Object.values(t)), ...Object.values(LESSON_TEXT), ', ']);
  assert.deepEqual(new Set(GENERATED_TEXT), engine);
});
