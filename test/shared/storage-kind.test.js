// The storage-kind rule (src/shared/storage-kind.ts): endpoint to kind, the R2 and AWS S3 endpoints a move
// target is built from, and the region requests are signed with. The dashboard imports the same file
// (admin-ui/src/screens/storage/storage-kind.ts), so both sides agree.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_REGION,
  R2_REGION,
  awsRegionOf,
  r2Endpoint,
  s3Endpoint,
  signingRegion,
  storageKind,
  usesKeys,
} from '../../dist/shared/storage-kind.js';
import { importSource } from '../admin-ui/ts-source.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';

test('the kind comes from the endpoint: file:, R2, AWS, anything else', () => {
  assert.equal(storageKind({ endpoint: 'file:///data/storage' }), 'local');
  assert.equal(storageKind({ endpoint: ' FILE:///srv/foliwake ' }), 'local');
  assert.equal(storageKind({ endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com` }), 'r2');
  assert.equal(storageKind({ endpoint: `https://${ACCOUNT}.eu.r2.cloudflarestorage.com` }), 'r2');
  assert.equal(storageKind({ endpoint: 'https://s3.eu-west-1.amazonaws.com' }), 's3');
  assert.equal(storageKind({ endpoint: 'http://127.0.0.1:8333' }), 'other');
  assert.equal(storageKind({ endpoint: 'https://r2.cloudflarestorage.com.example.net' }), 'other');
  assert.equal(storageKind({ endpoint: 'https://notamazonaws.com' }), 'other');
  assert.equal(storageKind({ endpoint: '', region: 'eu-west-1' }), 's3');
  assert.equal(storageKind({ endpoint: '' }), 'other');
  assert.equal(storageKind({ endpoint: 'not a url' }), 'other');
});

test('a move target builds its endpoint: R2 from an account ID, AWS S3 from a region', () => {
  assert.equal(r2Endpoint(ACCOUNT), `https://${ACCOUNT}.r2.cloudflarestorage.com`);
  assert.equal(storageKind({ endpoint: r2Endpoint(ACCOUNT) }), 'r2');
  assert.equal(r2Endpoint('not-an-account'), null);
  assert.equal(r2Endpoint(ACCOUNT.toUpperCase()), null, 'account IDs are lowercase hex');
  assert.equal(r2Endpoint(`${ACCOUNT}.evil.example`), null);
  assert.equal(s3Endpoint('eu-west-1'), 'https://s3.eu-west-1.amazonaws.com');
  assert.equal(storageKind({ endpoint: s3Endpoint('ap-southeast-2') }), 's3');
  assert.equal(awsRegionOf(s3Endpoint('us-gov-west-1')), 'us-gov-west-1');
  assert.equal(s3Endpoint('EU-WEST-1'), null);
  assert.equal(s3Endpoint('eu-west-1.evil.example/x'), null);
});

test('the region an AWS endpoint names', () => {
  assert.equal(awsRegionOf('https://s3.eu-west-1.amazonaws.com'), 'eu-west-1');
  assert.equal(awsRegionOf('https://s3-ap-southeast-2.amazonaws.com'), 'ap-southeast-2');
  assert.equal(awsRegionOf('https://bucket.s3.eu-central-1.amazonaws.com'), 'eu-central-1');
  assert.equal(awsRegionOf('https://s3.amazonaws.com'), null);
  assert.equal(awsRegionOf(`https://${ACCOUNT}.r2.cloudflarestorage.com`), null);
});

test('the signing region: written, else what the kind implies; none for local disk', () => {
  assert.equal(signingRegion({ endpoint: 'file:///data/storage', region: 'us-east-1' }), null);
  assert.equal(signingRegion({ endpoint: r2Endpoint(ACCOUNT) }), R2_REGION);
  assert.equal(signingRegion({ endpoint: r2Endpoint(ACCOUNT), region: 'us-east-1' }), 'us-east-1', 'written wins');
  assert.equal(signingRegion({ endpoint: 'https://s3.eu-west-1.amazonaws.com' }), 'eu-west-1');
  assert.equal(signingRegion({ endpoint: 'https://s3.amazonaws.com' }), DEFAULT_REGION);
  assert.equal(signingRegion({ endpoint: 'http://127.0.0.1:8333' }), DEFAULT_REGION);
  assert.equal(signingRegion({ endpoint: 'http://127.0.0.1:8333', region: 'hel1' }), 'hel1');
  assert.equal(usesKeys('local'), false);
  for (const kind of ['r2', 's3', 'other']) assert.equal(usesKeys(kind), true);
});

test('the dashboard reads the kind with the same rule', async () => {
  const dashboard = await importSource('screens/storage/storage-kind.ts');
  const endpoints = ['file:///d', r2Endpoint(ACCOUNT), s3Endpoint('eu-west-1'), 'http://127.0.0.1:8333', ''];
  for (const endpoint of endpoints) {
    assert.equal(dashboard.storageKind({ endpoint }), storageKind({ endpoint }), endpoint);
  }
  for (const kind of ['local', 'r2', 's3', 'other']) assert.equal(dashboard.usesKeys(kind), usesKeys(kind), kind);
});
