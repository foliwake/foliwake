// Status texts of a content source on Sources (admin-ui/src/screens/sources/source-status.ts): one badge
// for the most useful evidenced state, the connection check and the content update. Times are left
// unknown (`at: null`) so the texts do not depend on today's date.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { pageCount, plainReason, statusParts } = await importSource('screens/sources/source-status.ts');

const source = ({
  plugin = 'installed',
  enabled = true,
  mode = 'snapshot',
  check = 'never',
  sync = 'never',
  revision = 'r1',
} = {}) => ({
  id: 'docs',
  enabled,
  mode,
  states: { plugin, check, sync, config: { revision } },
});
const view = ({ inputs = {}, pages = [] } = {}) => ({ available: true, pages, preview: { at: null, inputs } });
const badge = (...args) => statusParts(...args).badge;

describe('source status', () => {
  test('a diagnostic loses its machine codes', () => {
    assert.equal(plainReason('SOURCE_FETCH_FAILED: the folder is gone (ENOENT_FOLDER)'), 'the folder is gone');
    assert.equal(plainReason('Plain words stay.'), 'Plain words stay.');
    const limited = 'plugin "git-markdown" scan: SOURCE_RATE_LIMITED: the host\'s remaining request budget is low';
    assert.equal(plainReason(limited), "the host's remaining request budget is low", 'nor the plugin call');
  });

  test('the page count covers this source in the preview, not live-only pages', () => {
    const pages = [
      { source: 'docs', state: 'changed' },
      { source: 'docs', state: 'live-only' },
      { source: 'other', state: 'new' },
    ];
    assert.equal(pageCount(view({ pages }), 'docs'), '1 page in the current preview');
    assert.equal(
      pageCount(view({ pages: [...pages, { source: 'docs', state: 'same' }] }), 'docs'),
      '2 pages in the current preview',
    );
  });

  test('the badge says why a source cannot run before anything else', () => {
    assert.deepEqual(badge(source({ plugin: 'disabled' }), null), {
      kind: 'neutral',
      text: 'Disabled by configuration',
    });
    assert.deepEqual(badge(source({ plugin: 'unavailable' }), null), { kind: 'warning', text: 'Plugin unavailable' });
    assert.deepEqual(badge(source({ enabled: false }), null), { kind: 'neutral', text: 'Paused' });
    const failed = { failed: true, at: null, reason: 'x', selected: { at: null } };
    assert.deepEqual(badge(source({ sync: failed }), null), { kind: 'warning', text: 'Update failed' });
  });

  test('a working folder is in the preview or waits for one', () => {
    assert.deepEqual(badge(source({ mode: 'working-folder' }), view()), { kind: 'good', text: 'In the preview' });
    assert.deepEqual(badge(source({ mode: 'working-folder' }), null), { kind: 'neutral', text: 'No preview yet' });
    assert.equal(statusParts(source({ mode: 'working-folder' }), null).content, 'Read when the preview is prepared');
  });

  test('a snapshot source tells fetched content from content in the preview', () => {
    const fetched = { at: null };
    assert.deepEqual(badge(source(), view()), { kind: 'neutral', text: 'Not fetched yet' });
    assert.deepEqual(badge(source({ sync: fetched }), view({ inputs: { docs: {} } })), {
      kind: 'good',
      text: 'Content available',
    });
    assert.deepEqual(badge(source({ sync: fetched }), view({ inputs: null })), {
      kind: 'neutral',
      text: 'Preview inputs not recorded',
    });
    assert.deepEqual(badge(source({ sync: fetched }), view()), { kind: 'info', text: 'Fetched, not in the preview' });
    assert.equal(statusParts(source(), null).content, 'No content update yet');
    assert.equal(statusParts(source({ sync: fetched }), null).content, 'Updated at an unknown time');
  });

  test('a failed update names the attempt and the copy still used', () => {
    const failed = { failed: true, at: null, reason: 'x', selected: { at: null } };
    assert.equal(
      statusParts(source({ sync: failed }), null).content,
      'Latest attempt at an unknown time · previous version at an unknown time',
    );
    assert.equal(
      statusParts(source({ sync: { ...failed, selected: null } }), null).content,
      'Latest attempt at an unknown time',
    );
  });

  test('a connection check is never shown as fetched content and goes stale with the settings', () => {
    const passed = { ok: true, at: null, configRevision: 'r1' };
    assert.equal(statusParts(source(), null).connection, 'Not checked');
    assert.equal(statusParts(source({ check: passed }), null).connection, 'Passed at an unknown time');
    assert.equal(
      statusParts(source({ check: passed, revision: 'r2' }), null).connection,
      'Passed at an unknown time · settings changed since',
    );
    const failed = { ok: false, at: null, configRevision: 'r1', code: 'SOURCE_AUTH' };
    assert.equal(statusParts(source({ check: failed }), null).connection, 'Failed at an unknown time');
    assert.equal(
      statusParts(source({ check: { ...failed, code: 'SOURCE_UNSUPPORTED' } }), null).connection,
      'Not supported on this server',
    );
    assert.equal(statusParts(source({ check: passed }), null).badge.text, 'Not fetched yet');
  });

  test('a CLI-push source nothing was sent to: «Nothing sent yet» and how pages arrive, even after a failed update', () => {
    const failed = { failed: true, at: null, reason: 'x', code: 'SOURCE_SYNC_FAILED', attempt: 1, selected: null };
    const push = { ...source({ sync: failed }), plugin: 'cli-push', pushed: false };
    assert.deepEqual(statusParts(push, null), {
      badge: { kind: 'neutral', text: 'Nothing sent yet' },
      connection: 'Nothing to check before the first push',
      content: 'Pages arrive with foliwake preview',
    });
    assert.equal(badge({ ...push, pushed: true }, null).text, 'Update failed', 'after a push, a failure is a failure');
  });
});
