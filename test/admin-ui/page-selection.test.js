// The selection of Pages (admin-ui/src/screens/pages/select-rules.ts and selection.ts): it starts as every page
// to publish; folder and page rules, the nearest one deciding as the server resolves `select`; the count from
// the folders' counts; the `select` sent; and a new preview, over which it is kept.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const rules = await importSource('screens/pages/select-rules.ts');
const { previewChanged } = await importSource('screens/pages/selection.ts');
const { keep, keptSelection, said, sameDecision, withPreview } = await importSource('screens/pages/kept-selection.ts');
const {
  everything,
  nothing,
  folderState,
  isPageSelected,
  publishableNow,
  selectedCount,
  setFolder,
  setPages,
  toSelect,
} = rules;
const { fittedTo, isEverything, settled } = rules;

// toPublish per folder: / 7, /lessons 5, /lessons/ge 3, /lessons/ge/signs 2, /help 2
const TO_PUBLISH = { '/': 7, '/lessons': 5, '/lessons/ge': 3, '/lessons/ge/signs': 2, '/help': 2 };
const count = (selection) => selectedCount(selection, (folder) => TO_PUBLISH[folder]);
const ka = { id: 'signs-ka', folder: '/lessons/ge/signs' };
const faq = { id: 'faq', folder: '/help' };

describe('Pages selection rules', () => {
  test('everything to publish is the folder / ticked', () => {
    const all = everything();
    assert.equal(isEverything(all), true);
    assert.equal(isPageSelected(all, ka), true);
    assert.equal(folderState(all, '/lessons'), 'all');
    assert.equal(count(all), 7);
    assert.deepEqual(toSelect(all), { folders: ['/'] });
  });

  test('everything except a page and a folder', () => {
    let s = setPages(everything(), [faq], false);
    s = setFolder(s, '/lessons/ge', false);
    assert.equal(isPageSelected(s, faq), false);
    assert.equal(isPageSelected(s, ka), false);
    assert.equal(folderState(s, '/'), 'some');
    assert.equal(folderState(s, '/lessons'), 'some');
    assert.equal(folderState(s, '/lessons/ge'), 'none');
    assert.equal(count(s), 7 - 1 - 3);
    assert.deepEqual(toSelect(s), { folders: ['/'], excludeFolders: ['/lessons/ge'], exclude: ['faq'] });
  });

  test('a folder ticked again inside an unticked one: the nearest rule decides', () => {
    let s = setFolder(everything(), '/lessons', false);
    s = setFolder(s, '/lessons/ge/signs', true);
    assert.equal(isPageSelected(s, ka), true);
    assert.equal(isPageSelected(s, { id: 'x', folder: '/lessons/am' }), false);
    assert.equal(count(s), 7 - 5 + 2);
    assert.deepEqual(toSelect(s), { folders: ['/', '/lessons/ge/signs'], excludeFolders: ['/lessons'] });
  });

  test('ticking a folder drops the rules beneath it; a rule equal to its parent is not kept', () => {
    let s = setPages(everything(), [ka], false);
    s = setFolder(s, '/lessons/ge', true);
    assert.equal(isEverything(s), true, 'the page exception went with the folder tick');
    s = setFolder(nothing(), '/help', true);
    assert.deepEqual(toSelect(s), { folders: ['/help'] });
    assert.equal(count(s), 2);
  });

  test('pages ticked one by one from nothing are named pages', () => {
    const s = setPages(nothing(), [ka, faq], true);
    assert.deepEqual(toSelect(s), { pages: ['signs-ka', 'faq'] });
    assert.equal(count(s), 2);
    assert.equal(toSelect(setPages(s, [ka, faq], false)), null, 'nothing ticked: no select');
  });

  test('a count needs every ruled folder counted', () => {
    const s = setFolder(everything(), '/unknown', false);
    assert.equal(
      selectedCount(s, (folder) => TO_PUBLISH[folder]),
      null,
    );
  });

  test('what can be published now is computed; the selection it comes from keeps every rule', () => {
    const s = setPages(nothing(), [ka, faq], true);
    const now = publishableNow(s, new Set(['faq']));
    assert.deepEqual(toSelect(now), { pages: ['faq'] });
    assert.deepEqual(toSelect(s), { pages: ['signs-ka', 'faq'] });
    assert.equal(publishableNow(now, new Set(['faq'])), now, 'the same selection when nothing drops out');
  });

  test('the screen says that a new preview came only after a change by hand', () => {
    assert.equal(previewChanged(null, 'sr_b', true), false, 'the first read is not a change');
    assert.equal(previewChanged('sr_a', 'sr_b', false), false);
    assert.equal(previewChanged('sr_a', 'sr_b', true), true);
    assert.equal(previewChanged('sr_a', 'sr_a', true), false);
  });
});

// Invariant: what was said about publishing stays as said for as long as the preview it was said about is under
// review, whatever else happens, and nothing said about another preview is taken.
describe('the kept selection', () => {
  const without = (state) => {
    const selection = setPages(setFolder(state.selection, '/lessons', false), [faq], false);
    return said(state, state.release, { selection });
  };
  /** The Pages screen opens: it reads the kept selection, then the release view with its preview. */
  const opened = (site, release) => {
    const first = withPreview(keptSelection(site), null, false); // the release view is not read yet
    return keep(site, withPreview(first, release, false));
  };

  test('leaving Pages and coming back finds the same exclusions, page and folder', () => {
    const before = keep('a', without(opened('a', 'sr_1')));
    const after = opened('a', 'sr_1');
    assert.equal(after, before);
    assert.deepEqual(toSelect(after.selection), { folders: ['/'], excludeFolders: ['/lessons'], exclude: ['faq'] });
  });

  test('another preview keeps the exclusions and says so, also when it came while the screen was away', () => {
    const before = keep('b', without(opened('b', 'sr_1')));
    const after = opened('b', 'sr_2');
    assert.deepEqual(toSelect(after.selection), toSelect(before.selection));
    assert.equal(after.carried, true);
    assert.equal(opened('b', 'sr_2').carried, true, 'until someone answers it');
    assert.equal(said(after, 'sr_2', {}).carried, false, 'the next word about pages answers it');
    opened('c', 'sr_1');
    assert.equal(opened('c', 'sr_2').carried, false, 'nothing was changed by hand');
  });

  test('the consent to publish the older version of a source is asked again for another preview', () => {
    keep('i', said(opened('i', 'sr_1'), 'sr_1', { useSelected: ['docs'] }));
    assert.deepEqual(opened('i', 'sr_2').useSelected, []);
  });

  test('what the new preview does not have is not sent, and not forgotten', () => {
    const folderOf = new Map([
      ['faq', '/help'],
      ['signs-ka', '/signs'],
    ]);
    const chosen = setPages(setFolder(everything(), '/lessons', false), [faq, { id: 'gone', folder: '/help' }], false);
    const fitted = fittedTo(chosen, folderOf);
    assert.deepEqual(
      toSelect(fitted),
      { folders: ['/'], exclude: ['faq'] },
      'no folder or page the server would refuse',
    );
    const back = new Map([...folderOf, ['gone', '/help'], ['new', '/lessons/ge']]);
    const again = { folders: ['/'], excludeFolders: ['/lessons'], exclude: ['faq', 'gone'] };
    assert.deepEqual(toSelect(fittedTo(chosen, back)), again, 'the page and the folder came back');
  });

  test('a page that moved takes its tick along', () => {
    const chosen = setPages(nothing(), [ka], true);
    const moved = settled(chosen, new Map([['signs-ka', '/signs']]));
    assert.equal(folderState(moved, '/signs'), 'some');
    assert.equal(isEverything(setFolder(moved, '/', true)), true);
    assert.deepEqual(toSelect(setFolder(moved, '/signs', false)), null, 'unticking its new folder unticks it');
  });

  test('sites do not share it', () => {
    keep('d', without(opened('d', 'sr_1')));
    assert.equal(isEverything(opened('e', 'sr_1').selection), true);
  });

  test('what is said about another preview, or before one was read, is not taken', () => {
    const state = opened('f', 'sr_2');
    for (const preview of ['sr_1', null]) assert.equal(said(state, preview, { selection: nothing() }), state);
  });

  test('a decision is one site, one preview and one revision; every word makes another one', () => {
    const state = opened('g', 'sr_1');
    const of = ({ release, revision }, site = 'g') => ({ site, preview: release, revision });
    assert.equal(sameDecision(of(state), of(opened('g', 'sr_1'))), true);
    const later = [without(state), said(state, 'sr_1', { useSelected: ['docs'] }), withPreview(state, 'sr_2', false)];
    for (const other of later) assert.equal(sameDecision(of(state), of(other)), false);
    assert.equal(sameDecision(of(state), of(state, 'h')), false);
    const back = without(without(state));
    assert.notEqual(back.revision, without(state).revision, 'also when the same is said again');
  });
});
