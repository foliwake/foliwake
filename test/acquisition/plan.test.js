// Method choice by budgets (GA-3, GAQ-2; design §2.5): pure decisions made
// before any download.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { plan } from '../../dist/sources/acquisition/plan.js';
import { DEFAULT_ACQUISITION_OPTIONS } from '../../dist/sources/acquisition/provider.js';

const NOW = Date.UTC(2026, 9, 20, 12);
const base = { files: 3, bytes: 3000, archiveBytes: 5_000_000, archiveRequests: 2, hostRemaining: null, jobRequests: 50_000, jobBytes: 1024 ** 3, archiveToken: true, now: NOW, options: DEFAULT_ACQUISITION_OPTIONS };

test('nothing to download: no method, no request', () => {
  assert.deepEqual(plan({ ...base, files: 0, bytes: 0 }), { method: 'none' });
});

test('a small folder in a huge repository uses per-file even on the first sync', () => {
  assert.equal(plan({ ...base, files: 40, bytes: 400_000, archiveBytes: 2_000_000_000 }).method, 'per-file');
});

test('a bulk change uses the archive; thresholds are configurable', () => {
  assert.equal(plan({ ...base, files: 900, bytes: 20_000_000, archiveBytes: 30_000_000 }).method, 'archive');
  assert.equal(plan({ ...base, files: 20, bytes: 20_000, archiveBytes: 30_000_000, options: { ...DEFAULT_ACQUISITION_OPTIONS, perFileMaxFiles: 10 } }).method, 'archive');
  // An unknown archive size never makes the archive look free: per-file within its thresholds.
  assert.equal(plan({ ...base, files: 20, bytes: 20_000, archiveBytes: null }).method, 'per-file');
});

test('a job budget too small for every method: SOURCE_LIMIT_EXCEEDED-kind refusal, nothing downloaded', () => {
  const p = plan({ ...base, files: 900, bytes: 20_000_000, archiveBytes: 30_000_000, jobRequests: 1 });
  assert.equal(p.refuse, 'job');
  assert.match(p.message, /nothing was downloaded/);
  assert.equal(plan({ ...base, jobBytes: 10, archiveBytes: 100 }).refuse, 'job');
});

test('a known low host budget plans the archive in advance (GAQ-2), and refuses with retryAfterMs when nothing fits', () => {
  const window = { limit: 5000, remaining: 545, resetMs: NOW + 600_000 }; // reserve 500 → 45 usable
  assert.equal(plan({ ...base, files: 100, bytes: 100_000, archiveBytes: 1_000_000, hostRemaining: window }).method, 'archive');
  const none = plan({ ...base, files: 100, bytes: 100_000, archiveBytes: 1_000_000, hostRemaining: { ...window, remaining: 10 } });
  assert.deepEqual([none.refuse, none.retryAfterMs], ['host', 600_000]);
});

test('GitLab: no archive token before the deadline → per-file; a forced archive without a token is refused as a host limit', () => {
  assert.equal(plan({ ...base, files: 900, bytes: null, archiveBytes: 10_000_000, archiveRequests: 1, archiveToken: false }).method, 'per-file');
  assert.equal(plan({ ...base, archiveToken: false, options: { ...DEFAULT_ACQUISITION_OPTIONS, method: 'archive' } }).refuse, 'host');
});

test('a forced method (per-source override) is honoured within the budgets', () => {
  assert.equal(plan({ ...base, files: 900, bytes: 9_000_000, options: { ...DEFAULT_ACQUISITION_OPTIONS, method: 'per-file' } }).method, 'per-file');
  assert.equal(plan({ ...base, options: { ...DEFAULT_ACQUISITION_OPTIONS, method: 'archive' } }).method, 'archive');
});
