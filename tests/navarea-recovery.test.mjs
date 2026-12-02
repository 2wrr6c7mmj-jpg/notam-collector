import test from 'node:test';
import assert from 'node:assert/strict';
import {
  navareaSources, collectNavareaSource, withoutListingVersions, navareaRefusalRetryAt, projectNavareaPublicRecord, NAVAREA_MAX_RECORD_BYTES,
} from '../site/lib/navarea-pacific.ts';
import {navareaStorageBytes} from '../site/lib/navarea-storage-codec.ts';

const NOW = Date.UTC(2026, 11, 2, 9, 0);
const HOUR = 3600000, DAY = 24 * HOUR;
const XIV = navareaSources.find(s => s.id === 'navarea-xiv');
const IX = navareaSources.find(s => s.id === 'navarea-ix');
const budget = () => ({bodyRequests: 16, reserve: async (_kind, bytes) => bytes, finish() {}});
const status = (source, extra = {}) => ({...source, state: 'partial', checkedAt: NOW - DAY, fetchedAt: null, count: 0, pages: 0, detail: '', ...extra});
const response = (url, body, init = {}) => { const r = new Response(body, {status: 200, headers: {'content-type': 'text/html'}, ...init}); Object.defineProperty(r, 'url', {value: url}); return r; };
const oldDiagnostic = {schemaVersion: 1, attemptedAt: Date.UTC(2026, 10, 17), code: 'BODY_READ_FAILED', phase: 'body-read', requestKind: 'listing', httpStatus: 200};

// The record NAVAREA XIV has kept since one 403 on 2026-10-24.
const blockedXiv = () => ({items: [], navareaBackoff: {nextAllowedAt: Date.UTC(2026, 9, 24, 2), status: 403, blocked: true, reason: 'http'},
  status: status(XIV, {navareaDiagnostic: {schemaVersion: 1, attemptedAt: Date.UTC(2026, 9, 24), code: 'HTTP_ERROR', phase: 'http', requestKind: 'listing', httpStatus: 403}})});

test('a 403 is retried once a day, not blocked for good', async () => {
  const calls = [];
  const refuse = async url => { calls.push(url); return response(url, 'Forbidden', {status: 403}); };
  const first = await collectNavareaSource(XIV, blockedXiv(), {budget: budget(), fetcher: refuse, enabled: true, now: NOW});
  assert.equal(calls.length, 1, 'the old block no longer stops collection');
  assert.equal(first.navareaBackoff.nextAllowedAt, NOW + DAY);
  assert.equal(first.status.navareaDiagnostic.httpStatus, 403);
  assert.equal(first.status.navareaDiagnostic.attemptedAt, NOW, 'the diagnostic is the new attempt');

  const waiting = await collectNavareaSource(XIV, first, {budget: budget(), fetcher: refuse, enabled: true, now: NOW + 12 * HOUR});
  assert.equal(calls.length, 1, 'no request within the day');
  assert.match(waiting.status.detail, /待機中/);
  assert.equal(waiting.status.navareaDiagnostic.attemptedAt, NOW, 'the reason for waiting stays visible');

  await collectNavareaSource(XIV, first, {budget: budget(), fetcher: refuse, enabled: true, now: NOW + DAY});
  assert.equal(calls.length, 2, 'a day later it tries once more');
});

test('Retry-After longer than a day is honoured', () => {
  assert.equal(navareaRefusalRetryAt(null, NOW), NOW + DAY);
  assert.equal(navareaRefusalRetryAt('3600', NOW), NOW + DAY);
  assert.equal(navareaRefusalRetryAt(String(3 * 86400), NOW), NOW + 3 * DAY);
});

const ixUrl = IX.url;
const bodyUrl = n => `https://hydrography.paknavy.gov.pk/wp-content/plugins/navarea-warnings/custom_uploaded_warnings_for_navarea/20261201SEC%20${n}.txt`;
const index = numbers => `<html><body><h2>NAVAREA IX WARNINGS</h2><table>${numbers.map((n, i) => `<tr><td>${i + 1}</td><td>ARABIAN SEA</td><td>011200 UTC DEC 2026</td><td>${n}/26</td><td>EXERCISE</td><td><a href="/wp-content/plugins/navarea-warnings/custom_uploaded_warnings_for_navarea/20261201SEC ${n}.txt">View</a></td></tr>`).join('')}</table></body></html>`;
const body = n => `011200 UTC DEC 2026\nNAVAREA IX ${n}/26\nARABIAN SEA\nGUNNERY EXERCISE IN 24-00N 064-00E.\nNNNN\n`;
const ixFetcher = (numbers, calls = []) => async url => { calls.push(url); if (url === ixUrl) return response(url, index(numbers)); const n = numbers.find(x => url === bodyUrl(x)); return n ? response(url, body(n), {headers: {'content-type': 'text/plain'}}) : response(url, 'missing', {status: 404}); };

test('listing pages keep no earlier versions; warning versions are kept', async () => {
  const empty = {items: [], status: status(IX)};
  const one = await collectNavareaSource(IX, empty, {budget: budget(), fetcher: ixFetcher([501]), enabled: true, now: NOW});
  assert.equal(one.items.length, 1);
  const two = await collectNavareaSource(IX, one, {budget: budget(), fetcher: ixFetcher([502, 501]), enabled: true, now: NOW + 3 * HOUR});
  assert.equal(two.items.length, 2);
  assert.deepEqual(Object.keys(two.navareaCacheVersions).filter(k => k.startsWith(ixUrl + '|')), [], 'the changed listing is not archived');
  assert.ok(two.navareaCache[ixUrl].body.includes('502/26'));

  // Saved listing versions from earlier releases are dropped on the next collection.
  const legacy = {...two, navareaCacheVersions: {
    [`${ixUrl}|${'a'.repeat(64)}|v2`]: {body: 'x'.repeat(280000), fetchedAt: NOW - DAY},
    [`${bodyUrl(400)}|${'b'.repeat(64)}|v2`]: {body: body(400), fetchedAt: NOW - DAY},
  }};
  assert.deepEqual(Object.keys(withoutListingVersions(legacy, IX).navareaCacheVersions), [`${bodyUrl(400)}|${'b'.repeat(64)}|v2`]);
  const three = await collectNavareaSource(IX, legacy, {budget: budget(), fetcher: ixFetcher([502, 501]), enabled: true, now: NOW + 6 * HOUR});
  assert.deepEqual(Object.keys(three.navareaCacheVersions), [`${bodyUrl(400)}|${'b'.repeat(64)}|v2`], 'warning-body versions stay');
  // Even a collection that makes no request (waiting) writes the smaller record.
  const waiting = await collectNavareaSource(IX, {...legacy, navareaBackoff: {nextAllowedAt: NOW + DAY, status: 503, blocked: false, reason: 'http'}}, {budget: budget(), fetcher: async () => { throw Error('no request'); }, enabled: true, now: NOW});
  assert.equal(Object.keys(waiting.navareaCacheVersions).length, 1);
});

test('an old diagnostic does not stay on the public row; a capacity hold shows the hold', async () => {
  const saved = {items: [], status: status(IX, {navareaDiagnostic: oldDiagnostic})};
  // Not waiting: a collection that makes no request does not repeat the old failure.
  const disabled = await collectNavareaSource(IX, saved, {budget: budget(), fetcher: ixFetcher([501]), enabled: false, now: NOW});
  assert.equal(disabled.status.navareaDiagnostic, undefined);
  // A success clears it.
  const ok = await collectNavareaSource(IX, saved, {budget: budget(), fetcher: ixFetcher([501]), enabled: true, now: NOW});
  assert.equal(ok.status.navareaDiagnostic, undefined);
  assert.doesNotMatch(projectNavareaPublicRecord(ok).status.detail, /BODY_READ_FAILED/);
  // Over capacity: the public row names the hold, not the November failure.
  // Fill the saved record to just under the limit with incompressible warning-body versions.
  const big = {...saved, navareaCacheVersions: {}};
  const words = n => Array.from({length: n}, () => Math.random().toString(36)).join(' ');
  let i = 0;
  const add = n => { big.navareaCacheVersions[`${bodyUrl(i)}|${String(i++).padStart(64, '0')}|v2`] = {body: words(n), fetchedAt: NOW}; };
  add(150000);
  while (navareaStorageBytes(big) < NAVAREA_MAX_RECORD_BYTES - 30000) add(2000);
  while (navareaStorageBytes(big) < NAVAREA_MAX_RECORD_BYTES - 2000) add(60);
  assert.ok(navareaStorageBytes(big) <= NAVAREA_MAX_RECORD_BYTES);
  const held = await collectNavareaSource(IX, big, {budget: budget(), fetcher: ixFetcher([501]), enabled: true, now: NOW});
  assert.equal(held.navareaCapacityDeferred, true);
  assert.equal(held.status.navareaDiagnostic.code, 'CAPACITY_DEFERRED');
  assert.match(projectNavareaPublicRecord(held).status.detail, /CAPACITY_DEFERRED/);
});
