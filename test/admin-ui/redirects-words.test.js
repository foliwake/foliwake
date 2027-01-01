// What the Redirects screen says (admin-ui/src/screens/redirects/words.ts): the counts of the head, the path that is
// asked for a typed address, what an address answers, what is wrong with a row, and what a folder rule reaches. Never
// more than the server answered.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const words = await importSource('screens/redirects/words.ts');

const at = { source: 'content', path: 'moves.csv', tab: null, row: 41 };
const BOTH = { live: 'sr_1', preview: 'sr_2' };
const coverage = (more = {}) => ({
  ...{ pages: 0, examples: [], staying: [], exceptions: [], suppressed: [] },
  ...{ pagesStaying: 0, exactWins: 0, omitted: 0 },
  ...more,
});
const check = (more = {}) => ({ accepted: true, rows: 812, omitted: 0, errors: 0, notes: 0, skipped: [], ...more });

describe('the head', () => {
  test('counts live and the preview, and says how many rows differ', () => {
    const counts = { live: 640, preview: 1809, changes: 1169 };
    assert.equal(words.headText(BOTH, counts), 'Live: 640 rows. Preview: 1,809 rows. 1,169 rows differ.');
    const one = { live: 1, preview: 1, changes: 1 };
    assert.equal(words.headText(BOTH, one), 'Live: 1 row. Preview: 1 row. 1 row differs.');
    assert.match(words.headText(BOTH, { live: 2, preview: 2, changes: 0 }), /They are the same\.$/);
  });

  test('says which release is missing instead of a zero', () => {
    const none = { live: 0, preview: 0, changes: null };
    const nowhere = words.headText({ live: null, preview: null }, none);
    assert.equal(nowhere, 'This site has no preview yet, and nothing is published.');
    const first = words.headText({ live: null, preview: 'sr_2' }, { live: 0, preview: 3, changes: null });
    assert.equal(first, 'Nothing is published yet. Preview: 3 rows.');
    assert.equal(words.headText({ live: 'sr_1', preview: null }, none), 'Live: 0 rows. There is no preview.');
  });

  test('names a table by its file or tab, and a source only when it is not the default', () => {
    assert.equal(words.tableName(at), 'moves.csv');
    const sheet = { source: 'news', path: 'Publishing', tab: 'Moves' };
    assert.equal(words.tableName(sheet), 'Publishing, tab Moves (source news)');
    assert.equal(words.placeText({ ...at, row: 12345 }), 'moves.csv, row 12,345');
  });
});

describe('the path of a typed address', () => {
  test('a URL loses its host and the part after #, and keeps its query', () => {
    assert.equal(words.pathOf('https://old.example.com/news/bridge.html?x=1#top'), '/news/bridge.html?x=1');
    assert.equal(words.pathOf('//old.example.com/a'), '/a');
    assert.equal(words.pathOf('https://old.example.com'), '/');
    assert.equal(words.pathOf('old.example.com/news/a'), '/news/a');
  });

  test('a path stays, with a first slash added', () => {
    assert.equal(words.pathOf('  /news/Bridge.html '), '/news/Bridge.html');
    assert.equal(words.pathOf('news/bridge'), '/news/bridge');
    assert.equal(words.pathOf('index.html'), '/index.html');
    assert.equal(words.pathOf('/a/b.c/d'), '/a/b.c/d');
  });

  test('nothing typed asks nothing', () => {
    assert.equal(words.pathOf('   '), null);
    assert.equal(words.pathOf('#top'), null);
  });
});

describe('what an address answers', () => {
  const answer = (more) => ({ release: 'sr_1', source: null, destination: null, status: 404, ...more });

  test('a move names its status and where it goes, and the row that says so', () => {
    const match = { source: '/news/bridge.html', at: { ...at, row: 3 } };
    const moved = answer({ reason: 'redirect', status: 302, destination: '/news/new?x=1', match });
    const said = words.answerSaid(moved);
    assert.deepEqual([said.tone, said.title, said.destination], ['ok', 'Goes on (302, temporary)', '/news/new?x=1']);
    assert.equal(words.ruleText(moved), 'Row /news/bridge.html · moves.csv, row 3');
  });

  test('a folder rule is named by its pattern', () => {
    const match = { source: '/library/a', pattern: '/library/*', at };
    assert.equal(words.ruleText(answer({ reason: 'redirect', match })), 'Folder rule /library/* · moves.csv, row 41');
    assert.equal(words.ruleText(answer({ reason: 'absent' })), null);
  });

  test('a page, a removed address, no answer and an unread table are told apart', () => {
    assert.equal(words.answerSaid(answer({ reason: 'page', status: 200 })).title, 'A page (200)');
    assert.equal(words.answerSaid(answer({ reason: 'gone', status: 410 })).title, 'Gone (410)');
    const absent = words.answerSaid(answer({ reason: 'absent' }));
    assert.deepEqual([absent.tone, absent.title], ['none', 'No answer (404)']);
    const unread = words.answerSaid(answer({ reason: 'unavailable', status: 503 }));
    assert.deepEqual([unread.tone, unread.title], ['failed', 'Not known (503)']);
  });

  test('a status it does not know is shown as a number', () => {
    assert.equal(words.statusText(308), '308, permanent');
    assert.equal(words.statusText(307), '307');
  });
});

describe('the check of the source', () => {
  test('an accepted table says what is ready and what is left out', () => {
    assert.equal(words.acceptedText(check()), 'No problem: 812 rows are ready.');
    assert.equal(words.acceptedText(check({ omitted: 14 })), '812 rows are ready. 14 rows are left out.');
    assert.equal(words.acceptedText(check({ rows: 1, omitted: 1 })), '1 row is ready. 1 row is left out.');
  });

  test('a refused table says what to repair and that nothing is lost', () => {
    const text = words.refusedText(check({ accepted: false, errors: 3 }));
    assert.equal(text, 'Repair 3 errors in the source first. Live and the preview keep the rows they have.');
  });

  test('the stages that did not run are named with the reason', () => {
    assert.equal(words.skippedText(check()), null);
    const skipped = ['chains', 'targets'].map((stage) => ({ stage, reason: 'Sources must be unique.' }));
    assert.equal(words.skippedText(check({ skipped })), 'Not checked yet: chains, targets. Sources must be unique.');
  });

  test('a problem is placed by table, row and column, and a code it does not know stays a code', () => {
    const problem = { kind: 'error', code: 'REDIRECT_DUPLICATE', at, column: 'Source', fix: 'Keep one.' };
    assert.equal(words.problemPlace(problem), 'moves.csv, row 41, column Source');
    assert.equal(words.problemPlace({ ...problem, column: null }), 'moves.csv, row 41');
    assert.equal(words.whatOf('REDIRECT_DUPLICATE'), 'The old address stands in two rows');
    assert.equal(words.whatOf('REDIRECT_OF_TOMORROW'), 'REDIRECT_OF_TOMORROW');
  });
});

describe('what a folder rule reaches', () => {
  const rule = (destination) => ({ source: '/library/*', pattern: '/library/*', destination, status: 301, at });

  test('a count that was cut is "at least", with how much was checked', () => {
    const cut = coverage({ pages: 120, pagesAtLeast: true, candidatesChecked: 32000 });
    assert.equal(words.coverageTitle(rule('/guides/*'), cut), 'Reaches at least 120 pages');
    assert.equal(words.reachedText(cut), 'Pages reached: at least 120');
    assert.equal(words.cutText(cut), 'The server checked 32,000 addresses; more may work.');
    assert.equal(words.cutText(coverage({ pages: 2 })), null);
    assert.equal(words.coverageTitle(rule('/guides/*'), coverage({ pages: 1 })), 'Reaches 1 page');
  });

  test('a rule to one page says whether that page is there, and a 410 rule that all is gone', () => {
    assert.equal(words.coverageTitle(rule('/offers'), coverage({ pages: 1 })), 'Its page is there');
    assert.equal(words.coverageTitle(rule('/offers'), coverage()), 'Its page is missing');
    assert.equal(words.coverageTitle(rule(null), coverage()), 'Every address it matches is gone');
  });

  test('only the counts above zero are said, each with its addresses', () => {
    assert.deepEqual(words.coverageLines(coverage()), []);
    const lines = words.coverageLines(
      coverage({ pagesStaying: 2, staying: ['/library/a', '/library/b'], exactWins: 1, exceptions: ['/library/map'] }),
    );
    assert.deepEqual(lines, [
      { text: '2 pages stay at the old address and win', paths: ['/library/a', '/library/b'] },
      { text: '1 row for one address wins over this rule', paths: ['/library/map'] },
    ]);
    const left = words.coverageLines(coverage({ omitted: 1, suppressed: ['/library/x'] }));
    assert.equal(left[0].text, '1 left-out row keeps its address without an answer');
  });
});

describe('an empty list', () => {
  test('says why: nothing fits, no changes, or no rows there', () => {
    assert.equal(words.noRowsText('preview', 'Bridge'), 'No row has “Bridge” in an address. Capitals matter.');
    assert.equal(words.noRowsText('changes', ''), 'No changes: the preview and live have the same rows.');
    assert.equal(words.noRowsText('live', ''), 'Live has no rows.');
    assert.equal(words.amountText(100, 100000), '100 of 100,000');
  });
});
