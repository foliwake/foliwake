// Conformance check groups (conformance.ts runKit): identity, partial media, changes, empty and unavailable sources.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { readSelection, sourceDir } from './snapshots.js';

import { type ConformanceKit, isRecord } from './conformance-kit.js';

/** An upstream rename and a partial media failure. */
export function identityChecks({ plugin, prepare }: ConformanceKit): void {
  test('identity: an upstream rename keeps every page id', async (t) => {
    const { fixture, sync, cleanup } = await prepare();
    try {
      if (!fixture.rename) return t.skip('the fixture has no rename');
      const first = await sync();
      assert.equal(first.status, 'selected');
      await fixture.rename();
      const second = await sync();
      assert.ok(second.accepted, second.message);
      assert.deepEqual(
        second.items.map((i) => [i.native_id, i.page_id]).sort(),
        first.items.map((i) => [i.native_id, i.page_id]).sort(),
      );
    } finally {
      await cleanup();
    }
  });

  // The failure may be reported by readPage OR
  // readMedia, with the plugin's own diagnosable code (SOURCE_MEDIA_INCOMPLETE
  // is not required); it must name the page whose media is broken, and the
  // incomplete snapshot must not be selected — the previous selection stays.
  test('partial media failure: a diagnosable error tied to the page, the incomplete snapshot not selected, the previous selection kept', async (t) => {
    const { fixture, site, source, sync, cleanup } = await prepare();
    try {
      if (!fixture.breakMedia) return t.skip('the fixture cannot break media');
      const first = await sync();
      assert.equal(first.status, 'selected');
      const selectedBefore = await readSelection(site, source.id);
      const selectionFile = path.join(sourceDir(site, source.id), 'selected.json');
      const selectionBytes = await readFile(selectionFile, 'utf8');
      const affected = await fixture.breakMedia();
      const pages = new Set(first.items.map((i) => i.native_id));
      const broken = await sync();
      assert.equal(broken.accepted, false, broken.message);
      assert.notEqual(broken.status, 'selected');
      assert.equal(broken.snapshot, null, 'no snapshot of the incomplete job');
      const tied = broken.diagnostics.filter(
        (d) =>
          d.severity === 'error' &&
          (d.operation === 'readPage' || d.operation === 'readMedia') &&
          d.nativeId !== null &&
          (typeof affected === 'string' ? d.nativeId === affected : pages.has(d.nativeId)) &&
          typeof d.code === 'string' &&
          d.code.length > 0 &&
          d.message.length > 0,
      );
      assert.ok(
        tied.length > 0,
        `an error from readPage or readMedia naming the page with the broken media${typeof affected === 'string' ? ` (${affected})` : ''}: ${JSON.stringify(broken.diagnostics)}`,
      );
      assert.deepEqual(await readSelection(site, source.id), selectedBefore, 'the previous selection stays');
      assert.equal(
        await readFile(selectionFile, 'utf8'),
        selectionBytes,
        'the selection record is unchanged (a sync never writes live/preview; nothing is re-selected)',
      );
      assert.deepEqual(
        broken.selected,
        selectedBefore === null
          ? null
          : {
              snapshot: selectedBefore.snapshot,
              sequence: selectedBefore.sequence,
              selected_at: selectedBefore.selected_at,
            },
      );
    } finally {
      await cleanup();
    }
  });
}

/** A change during a fetch. */
export function changeCheck({ plugin, prepare }: ConformanceKit): void {
  test('a change during a fetch: either pinned (immutable revision) or SOURCE_CHANGED, never mislabeled', async (t) => {
    let fire: (() => Promise<void>) | null = null;
    const wrap = (value: unknown): unknown => {
      if (!isRecord(value)) return value;
      const beginScan = value.beginScan;
      if (typeof beginScan !== 'function') return value;
      return new Proxy(value, {
        get(target, key, receiver) {
          if (key !== 'beginScan') return Reflect.get(target, key, receiver);
          return async (...args: unknown[]) => {
            const handle: unknown = await Reflect.apply(beginScan, target, args);
            if (fire) await fire();
            return handle;
          };
        },
      });
    };
    const { fixture, site, source, sync, cleanup } = await prepare(wrap);
    try {
      if (!fixture.change) return t.skip('the fixture cannot change during a fetch');
      const first = await sync();
      assert.equal(first.status, 'selected');
      fire = fixture.change;
      const during = await sync();
      fire = null;
      if (plugin.descriptor.capabilities.readMode === 'immutable-revision') {
        assert.ok(during.accepted, during.message);
        assert.equal(during.snapshot, first.snapshot, 'the pinned revision is read, not the changed upstream');
      } else {
        assert.ok(during.code === 'SOURCE_CHANGED' || during.accepted, during.message);
      }
      assert.ok((await readSelection(site, source.id)) !== null);
    } finally {
      await cleanup();
    }
  });
}

/** An empty answer and an unavailable source. */
export function availabilityChecks({ prepare }: ConformanceKit): void {
  // Two separate cases. An existing, reachable,
  // empty location is a successful empty discovery (selected, with the
  // engine's SOURCE_EMPTY_DISCOVERY warning); an unavailable location or an
  // access error never counts as empty and never selects.
  test('empty: a complete empty answer is selected, with the SOURCE_EMPTY_DISCOVERY warning', async (t) => {
    const { fixture, sync, cleanup } = await prepare();
    try {
      if (!fixture.makeEmpty) return t.skip('the fixture has no empty hook');
      const first = await sync();
      assert.equal(first.status, 'selected');
      await fixture.makeEmpty();
      const empty = await sync();
      assert.equal(empty.status, 'selected', `${empty.code}: ${empty.message}`);
      assert.equal(empty.accepted, true);
      assert.deepEqual(empty.items, []);
      assert.notEqual(empty.snapshot, first.snapshot);
      assert.ok(
        empty.diagnostics.some((d) => d.code === 'SOURCE_EMPTY_DISCOVERY' && d.severity === 'warning'),
        JSON.stringify(empty.diagnostics),
      );
    } finally {
      await cleanup();
    }
  });

  test('unavailable: never selects and is never reported as empty; the previous selection stays', async (t) => {
    const { fixture, site, source, sync, cleanup } = await prepare();
    try {
      if (!fixture.makeUnavailable) return t.skip('the fixture has no unavailable hook');
      const first = await sync();
      assert.equal(first.status, 'selected');
      const before = await readSelection(site, source.id);
      await fixture.makeUnavailable();
      const down = await sync();
      assert.equal(down.accepted, false, down.message);
      assert.notEqual(down.status, 'selected');
      assert.equal(down.snapshot, null);
      assert.ok(
        !down.diagnostics.some((d) => d.code === 'SOURCE_EMPTY_DISCOVERY'),
        'an unavailable source is not an empty discovery',
      );
      assert.notEqual(down.code, 'SOURCE_EMPTY_DISCOVERY');
      assert.deepEqual(await readSelection(site, source.id), before);
    } finally {
      await cleanup();
    }
  });
}
