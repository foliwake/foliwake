// Which answers to a listing are whole lists (src/store/whole-list.ts): only these say that an object is not there.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isWholeList } from '../../dist/store/whole-list.js';

const XMLNS = 'http://s3.amazonaws.com/doc/2006-03-01/';
const OPEN = `<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="${XMLNS}">`;
const list = (inner) => `${OPEN}<Name>b</Name><Prefix/>${inner}</ListBucketResult>\n`;
const object = (inner) => `<Contents>${inner}<Owner xsi:type="User"><ID>1</ID></Owner></Contents>`;
const SITE = object('<Key>site.json</Key><Size>4</Size>');
const WHOLE = '<IsTruncated>false</IsTruncated>';

test('a whole list, with objects or none, on its last page or before it', () => {
  assert.ok(isWholeList(list(WHOLE), 0, null));
  assert.ok(isWholeList(list(`${WHOLE}${SITE}${SITE}`), 2, null));
  assert.ok(isWholeList(list(`${SITE}${WHOLE}`), 1, null));
  const more = '<IsTruncated>true</IsTruncated><NextContinuationToken>n</NextContinuationToken>';
  assert.ok(isWholeList(list(`${more}${SITE}`), 1, 'n'));
});

const NOT_WHOLE = {
  'no list': ['', 0],
  'a page of a proxy': ['<html><body>Sign in</body></html>', 0],
  'a list that is cut off': [list(`${WHOLE}${SITE}`).slice(0, -30), 1],
  'an object that is cut off': [list(`${WHOLE}${SITE}<Contents><Key>site.json</Key>`), 1],
  'elements that cross': [list(`${WHOLE}<a><b></a></b>`), 0],
  'a stray opening': [list(`${WHOLE}<`), 0],
  'two lists': [list(WHOLE) + list(WHOLE), 0],
  'an object written with a space, which the reader does not see': [
    list(`${WHOLE}<Contents ><Key>site.json</Key><Size>4</Size></Contents >`),
    0,
  ],
  'an object without a name': [list(WHOLE + object('<Size>4</Size>')), 1],
  'an object without a size': [list(WHOLE + object('<Key>site.json</Key>')), 1],
  'a size that is no number': [list(WHOLE + object('<Key>site.json</Key><Size>many</Size>')), 1],
  'nothing said about more to come': [list(SITE), 1],
  'more to come, without the way to it': [list('<IsTruncated>true</IsTruncated>'), 0],
  'more to come, written differently': [list('<IsTruncated a="1">true</IsTruncated>'), 0],
};

for (const [what, [xml, read]] of Object.entries(NOT_WHOLE)) {
  test(`not a whole list: ${what}`, () => assert.equal(isWholeList(xml, read, null), false));
}
