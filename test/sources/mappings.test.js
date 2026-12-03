// Source path mappings (`sources[i].mappings`, src/sources/mappings.ts): the rule language, its checks
// at configuration load, and what a document gets from the first rule that fits. No I/O.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { mapDocument, pageMapperOf, parseMappings } from '../../dist/sources/mappings.js';
import { resolveSources } from '../../dist/sources/config.js';

const GADGET = [
  {
    match: '{*}[{topic}]/{*}[{subtopic}]/{lang}.md',
    path: '/lessons/ge/{topic}/{subtopic}/{lang}',
    metadata: { country: 'ge', topic: '{topic}', subtopics: ['{subtopic}'], lang: '{lang}', template: 'lesson' },
    note: 'lesson: topic folder / subtopic folder / course language',
  },
];

const compile = (rules) => {
  const parsed = parseMappings(rules);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.problems));
  return parsed.rules;
};
const problemsOf = (rules) => {
  const parsed = parseMappings(rules);
  assert.equal(parsed.ok, false);
  return parsed.problems;
};
const map = (rules, document) => mapDocument(compile(rules), document, 'gadget-ge');

test('the Gadget rule: path and metadata from the folder keys, the language from the file name', () => {
  const document = '1. Полив, подкормка, пересадка [plant_basics]/1. Сигналы листьев [plant_watering]/ru.md';
  const mapped = map(GADGET, document);
  assert.deepEqual(mapped, {
    kind: 'page',
    rule: 'rule 1 of source "gadget-ge"',
    values: {
      path: '/lessons/ge/plant_basics/plant_watering/ru',
      lang: 'ru',
      template: 'lesson',
      fields: { country: 'ge', topic: 'plant_basics', subtopics: ['plant_watering'] },
    },
    ruleFields: ['country', 'subtopics', 'topic'],
  });
});

test('a capture that cannot be a path segment, or a value that breaks its field rule, is an error naming the file and rule', () => {
  const upper = map(GADGET, '1. A [plant_basics]/1. B [Watering_signals]/ru.md');
  assert.equal(upper.kind, 'problem');
  assert.equal(upper.code, 'SOURCE_MAPPING_VALUE_INVALID');
  assert.match(upper.message, /^"1\. A \[plant_basics\]\/1\. B \[Watering_signals\]\/ru\.md": /);
  assert.match(upper.message, /\{subtopic\} = "Watering_signals" cannot be part of a page path .*\(rule 1 of source "gadget-ge"\)\.$/);
  // `draft.md` fits `{lang}.md` but is no language tag: a visible error, not a skipped file.
  const draft = map(GADGET, 'T [a]/S [b]/draft.md');
  assert.equal(draft.code, 'SOURCE_MAPPING_VALUE_INVALID');
  assert.match(draft.message, /"lang" = "draft" is not a language tag/);
  // The leftmost fit inside a segment: `{*}[{topic}]` on "x [a] [b]" captures "a] [b".
  assert.match(map(GADGET, 'x [a] [b]/S [c]/ru.md').message, /\{topic\} = "a\] \[b"/);
});

test('first rule that fits wins; ignore drops on purpose; nothing fits: SOURCE_PATH_UNMAPPED', () => {
  const rules = [
    { match: 'README.md', ignore: true },
    { match: '{**}/drafts/{*}.md', ignore: true },
    { match: 'about.md', path: '/about' },
    { match: '{**}/{name}.md', path: '/pages/{name}' },
    { match: 'notes/{x}.md', path: '/never/{x}' },
  ];
  assert.deepEqual(map(rules, 'README.md'), { kind: 'ignore', rule: 'rule 1 of source "gadget-ge"' });
  assert.equal(map(rules, 'a/b/drafts/x.md').kind, 'ignore');
  assert.equal(map(rules, 'drafts/x.md').kind, 'ignore', '{**} matches zero segments');
  assert.deepEqual(map(rules, 'about.md').values, { path: '/about', fields: {} });
  assert.equal(map(rules, 'notes/intro.md').values.path, '/pages/intro', 'the earlier, wider rule wins');
  const unmapped = map([{ match: '{lang}.md', path: '/{lang}' }], 'Georgia/notes.md');
  assert.equal(unmapped.code, 'SOURCE_PATH_UNMAPPED');
  assert.match(unmapped.fix, /"ignore": true/);
});

test('literals compare exactly after NFC; a rule without path gives metadata only', () => {
  const decomposed = 'Café [x]/ru.md'; // "Café" as macOS writes it (NFD)
  const rules = [{ match: 'Café [{k}]/{lang}.md', metadata: { key: '{k}', lang: '{lang}' } }];
  const mapped = map(rules, decomposed);
  assert.equal(mapped.kind, 'page');
  assert.deepEqual(mapped.values, { lang: 'ru', fields: { key: 'x' } });
  assert.equal(map(rules, 'cafe [x]/ru.md').code, 'SOURCE_PATH_UNMAPPED', 'case is not folded');
});

test('rules are checked when the configuration loads', () => {
  assert.deepEqual(problemsOf([]), ['"mappings" must be a list of 1 to 50 rules (leave the key out for none)']);
  const problems = problemsOf([
    { match: '{a}{b}.md' },
    { match: '{a}/{**}/{**}/x.md' },
    { match: 'x/{lang}' },
    { match: '/abs.md' },
    { match: 'a.md', path: '/{nope}' },
    { match: '{k}.md', path: '/X/{k}' },
    { match: '{k}.md', metadata: { id: '{k}' } },
    { match: '{k}.md', metadata: { lang: 'not a tag' } },
    { match: '{k}.md', metadata: { title: ['a'] } },
    { match: 'r.md', ignore: true, path: '/r' },
    { match: 'q.md', extra: 1 },
    { match: 'b{.md' },
    { match: 'ok.md' },
    { match: 'ok.md', path: '/ok' },
  ]);
  const expected = [
    /^"mappings": rule 1: "match" has two placeholders in a row/,
    /^"mappings": rule 2: "match" uses \{\*\*\} more than once/,
    /^"mappings": rule 3: "match" must end with the file name of a Markdown document/,
    /^"mappings": rule 4: "match" is relative to the source/,
    /^"mappings": rule 5: "path" uses \{nope\}, which "match" does not capture/,
    /^"mappings": rule 6: "path" "\/X\/\{k\}" is not a normalized page path/,
    /^"mappings": rule 7: "metadata.id" cannot be set by a rule/,
    /^"mappings": rule 8: "metadata.lang" "not a tag" is not a language tag/,
    /^"mappings": rule 9: "metadata.title" must be text/,
    /^"mappings": rule 10: an "ignore" rule gives no "path" or "metadata"/,
    /^"mappings": rule 11: unknown key "extra"/,
    /^"mappings": rule 12: "match" has a "\{" without its "\}"/,
    /^"mappings": rule 14: "match" is the same as rule 13's, so it never applies/,
  ];
  assert.equal(problems.length, expected.length, problems.join('\n'));
  for (const [i, pattern] of expected.entries()) assert.match(problems[i], pattern);
});

test('a source entry with mappings: checked at load, part of configDigest, not of the plugin read digest', () => {
  const entry = { id: 'gadget-ge', plugin: 'local-markdown', owns: ['/lessons/ge'], settings: { root: '/tmp' } };
  const plain = resolveSources([entry], { configDir: '/tmp' });
  const mapped = resolveSources([{ ...entry, mappings: GADGET }], { configDir: '/tmp' });
  const other = resolveSources([{ ...entry, mappings: [{ ...GADGET[0], note: 'changed' }] }], { configDir: '/tmp' });
  assert.equal(plain.ok && mapped.ok && other.ok, true);
  const [p] = plain.sources;
  const [m] = mapped.sources;
  assert.equal(Object.hasOwn(p, 'mappings'), false, 'a source without mappings is as before');
  assert.equal(Object.hasOwn(p, 'readConfigDigest'), false);
  assert.deepEqual(m.mappings, GADGET);
  assert.notEqual(m.configDigest, p.configDigest);
  assert.equal(m.readConfigDigest, p.configDigest, 'the plugin reads with the same configuration');
  assert.notEqual(other.sources[0].configDigest, m.configDigest, 'any change of the rules changes the digest');
  const broken = resolveSources([{ ...entry, mappings: [{ match: '{a}{b}.md' }] }], { configDir: '/tmp' });
  assert.equal(broken.ok, false);
  assert.match(broken.problems[0].message, /^sources\[0\] \(gadget-ge\): "mappings": rule 1: "match" has two placeholders in a row/);
});

test('a content root mapper: each source by its folder; files of a source without rules get none', () => {
  const mapper = pageMapperOf([{ prefix: 'ge/', source: 'ge', rules: GADGET }, { prefix: 'site/', source: 'site', rules: [] }]);
  assert.equal(mapper('ge/T [a]/S [b]/ka.md').values.path, '/lessons/ge/a/b/ka');
  assert.equal(mapper('site/about.md'), null);
  assert.equal(pageMapperOf([{ prefix: '', source: 'x', rules: [] }]), null);
});

test('a capture with a list of values fits only those values, whatever the order of the rules', () => {
  const rules = [
    { match: '{*} [{topic}]/{*} [{subtopic}]/{lang:ru|en|ka}.md', path: '/lessons/ge/{topic}/{subtopic}/{lang}', metadata: { lang: '{lang}' } },
    { match: '{*} [{topic}]/{*} [{subtopic}]/questions.md', path: '/lessons/ge/{topic}/{subtopic}/questions' },
  ];
  const folder = '1. Полив [plant_basics]/1. Сигналы листьев [plant_watering]';
  const lesson = map(rules, `${folder}/en.md`);
  assert.equal(lesson.values.path, '/lessons/ge/plant_basics/plant_watering/en');
  assert.equal(lesson.values.lang, 'en');
  assert.equal(map(rules, `${folder}/questions.md`).rule, 'rule 2 of source "gadget-ge"');
  const de = map(rules, `${folder}/de.md`);
  assert.equal(de.code, 'SOURCE_PATH_UNMAPPED');
  assert.match(de.message, /Rule 1 lists \{lang:ru\|en\|ka\}, without "de"\.$/);
  assert.match(de.fix, /^Add "de" to the list of rule 1, or ignore it on purpose/);
  // A list value is literal text in its place, never a leftmost fit: `[a] [b]` is not `a] [b`.
  const listed = map([{ match: '{x} [{key:b|a}].md', metadata: { key: '{key}' } }], 'Знаки [a] [b].md');
  assert.deepEqual([listed.kind, listed.values.fields.key], ['page', 'b']);
  // The hint names the list that excludes the document, the other lists still applied.
  assert.match(map([{ match: '{x} [{key:b|a}]/{lang:ru}.md' }], 'Signs [a] [b]/de.md').fix, /^Add "de" to the list of rule 1/);
  assert.deepEqual(problemsOf([{ match: '{lang:ru||en}.md' }, { match: '{a:x|x}.md' }, { match: '{a:x}-{b:y}.md' }, { match: '{a:x}.md', path: '/{a:x}' }]), [
    '"mappings": rule 1: "match" has an empty value in {lang:ru||en}: write the values between single "|"',
    '"mappings": rule 2: "match" lists a value twice in {a:x|x}',
    '"mappings": rule 3: "match" has two lists of values in segment "{a:x}-{b:y}.md" (at most one {name:a|b} per segment)',
    '"mappings": rule 4: "path" uses {a:…}; a list of values belongs in "match", write {a} here',
  ]);
});
