import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {D1Shim} from '../runtime/d1.mjs';
import {
  HYDROPAC_PRIMARY_URL, HYDROPAC_FALLBACK_URL, hydropacSource, isHydropacUrl, isHydropacWarningUrl,
  splitHydropacList, parseHydropacList, hydropacSchedule, hydropacCancellations, hydropacGeometry,
  collectHydropacSource, projectHydropacPublicRecord, hydropacPurpose, hydropacCollectionEnabled, retryHydropacSource, HYDROPAC_RETRY_DELAY_MS,
} from '../site/lib/nga-hydropac.ts';
import {admitHydropacCollection} from '../site/lib/nav-collection-budget.ts';
import {getNavSources, MARITIME_SOURCE_PROFILE} from '../site/lib/nav-sources.ts';
import {refreshNavSource, navPayload, finishPendingHydropac} from '../site/lib/nav-store.ts';

// The in-force list as NGA published it at 011420Z DEC 26 (US government work).
const LIST = readFileSync(new URL('./fixtures/nga/DailyMemPAC.txt', import.meta.url), 'utf8');
const NOW = Date.UTC(2026, 11, 1, 15, 0);
const Z = s => Date.parse(s);
const migrations = new URL('../site/drizzle/', import.meta.url).pathname;
const freshDb = () => { const db = new D1Shim(path.join(mkdtempSync(path.join(tmpdir(), 'nc-')), 's.sqlite')); db.migrate(migrations); return db; };
const parsed = () => parseHydropacList(LIST, {listUrl: HYDROPAC_PRIMARY_URL, fetchedAt: NOW, now: NOW});
const byId = async id => (await parsed()).items.find(n => n.id === id);
const budget = () => { let used = 0; return {bodyRequests: 0, used: () => used, reserve: async (_kind, bytes) => { used++; return bytes; }, finish() {}}; };
const text = (body, status = 200, type = 'text/plain') => new Response(body, {status, headers: {'content-type': type}});

test('the list is split into every numbered warning with its issue time', () => {
  const list = splitHydropacList(LIST);
  assert.equal(list.asOf, Z('2026-12-01T14:20:00Z'));
  assert.equal(list.warnings.length, 162);
  assert.equal(list.unrecognized, 0);
  const ids = list.warnings.map(w => `${w.number}/${w.year}`);
  assert.equal(new Set(ids).size, 162, 'numbers are unique');
  assert.equal(list.warnings[0].dtg, '011208Z DEC 26');
  assert.ok(ids.includes('2242/2025'), 'a header with a (97) suffix is still a warning');
  assert.ok(ids.includes('111/2025'), 'a (GEN) suffix is still a warning');
  // Warnings that are not separated by blank lines still split at the issue time.
  assert.ok(list.warnings.find(w => w.number === 3537).body.startsWith('NORTH PACIFIC.'));
  assert.equal(list.warnings.every(w => w.dtg !== null), true);
});

test('a maintenance page or a page without the in-force time is not a list', () => {
  assert.throws(() => splitHydropacList('<!DOCTYPE html><html><body>Site maintenance</body></html>'), /HTML/);
  assert.throws(() => splitHydropacList('HYDROPAC 1/26.\nNORTH PACIFIC.'), /in-force time/);
  assert.throws(() => splitHydropacList('HYDROPAC IN FORCE AS OF 011420Z DEC 26.\n\nNothing here.'), /no warnings/);
});

test('only warnings with a coordinate in the East Asian window are kept', async () => {
  const {items, listed} = await parsed();
  assert.equal(listed, 162);
  assert.equal(items.length, 27);
  const ids = new Set(items.map(n => n.id));
  for (const id of ['HYDROPAC 3490/2026', 'HYDROPAC 3537/2026', 'HYDROPAC 3521/2026', 'HYDROPAC 1516/2026', 'HYDROPAC 2483/2026', 'HYDROPAC 3466/2026'])
    assert.ok(ids.has(id), id);
  assert.ok(!ids.has('HYDROPAC 3565/2026'), 'Reunion, Indian Ocean');
  assert.ok(!ids.has('HYDROPAC 3546/2026'), 'Chile, west longitudes');
  assert.ok(!ids.has('HYDROPAC 3556/2026'), 'an advisory without coordinates');
  assert.ok(!ids.has('HYDROPAC 3555/2026'), 'Bay of Bengal is west of 99E');
  for (const n of items) {
    assert.match(n.id, /^HYDROPAC \d{1,5}\/20\d{2}$/);
    assert.equal(n.navareaEvidence.warningIdentity, n.id);
    assert.equal(n.navareaEvidence.sourceInForceAt, Z('2026-12-01T14:20:00Z'));
    assert.ok(n.shapes.flatMap(s => s.points).some(([lat, lon]) => lat >= -5 && lat <= 66 && lon >= 99 && lon <= 180));
  }
});

test('daily windows that cross midnight become one interval per day', async () => {
  const n = await byId('HYDROPAC 3490/2026');
  assert.equal(n.purpose, 'firing');
  assert.equal(n.timeUncertain, false);
  assert.equal(n.validityPeriods.length, 31);
  assert.deepEqual(n.validityPeriods[0], {start: Z('2026-11-30T23:00Z'), end: Z('2026-12-01T09:00Z')});
  assert.deepEqual(n.validityPeriods.at(-1), {start: Z('2026-12-30T23:00Z'), end: Z('2026-12-31T09:00Z')});
  assert.equal(n.shapes.length, 1);
  assert.equal(n.shapes[0].kind, 'polygon');
  assert.equal(n.navareaEvidence.selfCancelAt, Z('2026-12-31T10:00Z'));
});

test('explicit ranges, alternates and whole-day ranges', async () => {
  const rocket = await byId('HYDROPAC 3537/2026');
  assert.equal(rocket.purpose, 'firing');
  assert.deepEqual(rocket.validityPeriods, [{start: Z('2026-12-05T21:00Z'), end: Z('2026-12-06T08:00Z')}]);
  assert.equal(rocket.timeUncertain, true, 'alternate days are not added and keep the schedule open');
  assert.deepEqual(rocket.shapes, [{kind: 'circle', points: [[31 + 14.14 / 60, 144 + 26.48 / 60]], radius: 25 * 1852, provenance: 'text'}]);

  const range = await byId('HYDROPAC 3521/2026');
  assert.deepEqual(range.validityPeriods, [{start: Z('2026-11-29T06:00Z'), end: Z('2026-12-04T19:30Z')}]);
  assert.equal(range.timeUncertain, false);
  assert.equal(range.shapes.length, 5, 'lettered areas stay separate polygons');

  const days = await byId('HYDROPAC 1516/2026');
  assert.deepEqual(days.validityPeriods, [{start: Z('2026-05-25T00:00Z'), end: Z('2027-01-01T00:00Z')}]);

  const guam = await byId('HYDROPAC 3524/2026');
  assert.deepEqual(guam.validityPeriods, [{start: Z('2026-12-03T01:15Z'), end: Z('2026-12-03T05:30Z')}, {start: Z('2026-12-04T01:15Z'), end: Z('2026-12-04T05:30Z')}]);

  const open = await byId('HYDROPAC 3549/2026');
  assert.deepEqual(open.validityPeriods, []);
  assert.equal(open.timeUncertain, true, 'UNTIL FURTHER NOTICE is not given an end');
  const until = await byId('HYDROPAC 2483/2026');
  assert.deepEqual(until.validityPeriods, [], 'IN PROGRESS UNTIL 15 DEC has no stated start');
  assert.equal(until.timeUncertain, true);
  assert.equal(until.shapes[0].kind, 'line');
  assert.equal(until.shapes[0].corridorHalfWidthMeters, 2 * 1852);
});

test('schedule forms named by the publisher', () => {
  const issued = Z('2026-10-25T00:00Z');
  const long = hydropacSchedule('1. GUNNERY 2200Z TO 1000Z DAILY 31 OCT AND 01, 13, 15 THRU 20, 22 THRU 27 AND 29 NOV IN AREA BOUND BY', issued);
  assert.equal(long.timeUncertain, false);
  assert.equal(long.periods.length, 1 + 1 + 1 + 6 + 6 + 1);
  assert.deepEqual(long.periods[0], {start: Z('2026-10-31T22:00Z'), end: Z('2026-11-01T10:00Z')});
  assert.deepEqual(long.periods.at(-1), {start: Z('2026-11-29T22:00Z'), end: Z('2026-11-30T10:00Z')});

  const dec = Z('2026-12-01T00:00Z');
  assert.deepEqual(hydropacSchedule('HAZARDOUS OPERATIONS 052100Z TO 060800Z DEC IN AREA', dec).periods, [{start: Z('2026-12-05T21:00Z'), end: Z('2026-12-06T08:00Z')}]);
  assert.deepEqual(hydropacSchedule('SURVEY OPERATIONS 02 THRU 07 DEC BY M/V X', dec).periods, [{start: Z('2026-12-02T00:00Z'), end: Z('2026-12-08T00:00Z')}]);
  assert.deepEqual(hydropacSchedule('OPERATIONS 0115Z TO 0530Z DAILY 03 AND 04 DEC IN', dec).periods.length, 2);
  // The year follows the issue time across the new year.
  assert.deepEqual(hydropacSchedule('OPERATIONS 20 DEC THRU 05 JAN IN AREA', dec).periods, [{start: Z('2026-12-20T00:00Z'), end: Z('2027-01-06T00:00Z')}]);
  assert.deepEqual(hydropacSchedule('OPERATIONS 302200Z TO 010400Z JAN IN AREA', dec).periods, [{start: Z('2026-12-30T22:00Z'), end: Z('2027-01-01T04:00Z')}]);
  const several = hydropacSchedule('SPACE DEBRIS 061800Z TO 061853Z, 071756Z TO 071848Z AND 081751Z TO 081844Z DEC IN', dec);
  assert.equal(several.periods.length, 3);
  assert.equal(several.timeUncertain, false);
  // Weekday exclusions are applied; 2026-12-04 is a Friday, 2026-12-05 a Saturday.
  const except = hydropacSchedule('HAZARDOUS OPERATIONS 0001Z TO 1600Z DAILY 01 THRU 07 DEC EXCEPT FRIDAYS AND SATURDAYS IN AREAS', dec);
  assert.equal(except.timeUncertain, false);
  assert.deepEqual(except.periods.map(p => new Date(p.start).getUTCDate()), [1, 2, 3, 6, 7]);
  // Anything not read leaves the schedule uncertain; nothing is invented.
  assert.equal(hydropacSchedule('OPERATIONS 01 DEC UNTIL FURTHER NOTICE', dec).timeUncertain, true);
  assert.equal(hydropacSchedule('OPERATIONS 0100Z TO 0300Z DAILY EXCEPT WEEKENDS', dec).timeUncertain, true);
  assert.equal(hydropacSchedule('OPERATIONS SUNRISE TO SUNSET 05 DEC', dec).timeUncertain, true);
  assert.deepEqual(hydropacSchedule('OPERATIONS 052100Z TO 060800Z DEC', null).periods, [], 'no issue time, no year');
});

test('cancellations: list, self with a time, and anything unread stays unapplied', () => {
  const issued = Z('2026-11-30T12:00Z');
  const list = hydropacCancellations(['CANCEL HYDROPAC 3279/26, 3280/26 AND 3434/26.'], 'HYDROPAC 3500/2026', issued);
  assert.deepEqual(list.map(e => [e.targetId, e.basis, e.effectiveAt, e.uncertain]), [
    ['HYDROPAC 3279/2026', 'issue-dtg', issued, false], ['HYDROPAC 3280/2026', 'issue-dtg', issued, false], ['HYDROPAC 3434/2026', 'issue-dtg', issued, false]]);
  const self = hydropacCancellations(['CANCEL THIS MSG 080001Z DEC 26.'], 'HYDROPAC 3500/2026', issued);
  assert.deepEqual(self, [{targetId: 'HYDROPAC 3500/2026', self: true, effectiveAt: Z('2026-12-08T00:01Z'), uncertain: false, conditional: false, basis: 'explicit-utc'}]);
  const malformed = hydropacCancellations(['CANCEL THIS MSG 3010001Z JAN 27.'], 'HYDROPAC 3500/2026', issued);
  assert.equal(malformed[0].uncertain, true);
  assert.equal(malformed[0].effectiveAt, null);
  const conditional = hydropacCancellations(['CANCEL HYDROPAC 1/26 WHEN OPERATIONS COMPLETE.'], 'HYDROPAC 3500/2026', issued);
  assert.equal(conditional[0].conditional, true);
  assert.equal(conditional[0].effectiveAt, null);
});

test('cancellations of the fixture are kept with the warning', async () => {
  const n = await byId('HYDROPAC 3466/2026');
  assert.deepEqual(n.navareaEvidence.cancels, ['HYDROPAC 3429/2026']);
  assert.equal(n.navareaEvidence.cancellationEffects[0].effectiveAt, n.issued);
  const m = await byId('HYDROPAC 2483/2026');
  assert.equal(m.navareaEvidence.selfCancelAt, Z('2026-12-16T00:01Z'));
});

test('geometry that cannot be proven stays as uncertain points', () => {
  const mixed = hydropacGeometry('A. IN 20-59.90S 125-14.04E AND IN AREAS BOUND BY: A. 20-50.50S 125-17.00E, 20-49.00S 125-19.00E, 20-52.50S 125-22.00E.');
  assert.equal(mixed.uncertain, true);
  assert.ok(mixed.shapes.every(s => s.kind === 'point' && s.partialBoundary));
  const single = hydropacGeometry('LIGHT 13-56.81N 124-21.29E UNLIT.');
  assert.deepEqual(single, {shapes: [{kind: 'point', points: [[13 + 56.81 / 60, 124 + 21.29 / 60]], provenance: 'text'}], uncertain: false});
});

test('only the two published addresses are requested, at most twice', async () => {
  assert.ok(isHydropacUrl(HYDROPAC_PRIMARY_URL) && isHydropacUrl(HYDROPAC_FALLBACK_URL));
  assert.ok(!isHydropacUrl(HYDROPAC_PRIMARY_URL + '&x=1'));
  assert.ok(!isHydropacUrl('https://msi.nga.mil/api/publications/download?type=view&key=16694640/SFH00000/DailyMemLAN.txt'));
  assert.ok(isHydropacWarningUrl(HYDROPAC_FALLBACK_URL + '#HYDROPAC-3490-2026'));

  const previous = {items: [], status: {...hydropacSource, state: 'pending', checkedAt: null, fetchedAt: null, count: 0, pages: 0, detail: ''}};
  const calls = [];
  const maintenance = async (url, init) => { calls.push([url, init.redirect, Object.keys(init.headers)]); return url === HYDROPAC_PRIMARY_URL ? text('<html>down</html>', 503, 'text/html') : text(LIST); };
  const b = budget();
  const first = await collectHydropacSource(hydropacSource, previous, {fetcher: maintenance, budget: b, now: NOW});
  assert.equal(b.used(), 1, 'one request in the first pass');
  assert.equal(first.status.state, 'error');
  assert.deepEqual(first.hydropacRetry, {schemaVersion: 1, at: NOW, url: HYDROPAC_FALLBACK_URL, first: 'HTTP 503'});
  const fallback = await retryHydropacSource(hydropacSource, first, {fetcher: maintenance, now: NOW + HYDROPAC_RETRY_DELAY_MS});
  assert.deepEqual(calls.map(c => c[0]), [HYDROPAC_PRIMARY_URL, HYDROPAC_FALLBACK_URL]);
  assert.ok(calls.every(c => c[1] === 'manual' && c[2].join() === 'Accept'), 'no redirects followed and no identifying headers');
  assert.equal(fallback.status.state, 'ok');
  assert.equal(fallback.hydropacRetry, undefined);
  assert.equal(fallback.items.length, 27);
  assert.equal(fallback.hydropac.url, HYDROPAC_FALLBACK_URL);
  assert.ok(fallback.items.every(n => n.sourceUrl.startsWith(HYDROPAC_FALLBACK_URL + '#HYDROPAC-')));

  calls.length = 0;
  const primary = await collectHydropacSource(hydropacSource, previous, {fetcher: async (url, init) => { calls.push([url]); return text(LIST); }, budget: budget(), now: NOW});
  assert.equal(calls.length, 1, 'nothing more is requested when the list was read');
  assert.equal(primary.hydropac.url, HYDROPAC_PRIMARY_URL);
  assert.equal(primary.hydropacRetry, undefined);

  // Both fail: the previous record is kept as it was.
  const pending = await collectHydropacSource(hydropacSource, fallback, {fetcher: async () => { throw new TypeError('fetch failed'); }, budget: budget(), now: NOW + 7200000});
  const failed = await retryHydropacSource(hydropacSource, pending, {fetcher: async () => { throw new TypeError('fetch failed'); }, now: NOW + 7200000 + HYDROPAC_RETRY_DELAY_MS});
  assert.equal(failed.status.state, 'error');
  assert.equal(failed.items, fallback.items);
  assert.equal(failed.hydropac, fallback.hydropac);
  assert.equal(failed.status.fetchedAt, fallback.status.fetchedAt);

  // A redirect or an older list is not accepted.
  const moved = await collectHydropacSource(hydropacSource, fallback, {fetcher: async () => new Response(null, {status: 302, headers: {location: 'https://example.com/'}}), budget: budget(), now: NOW});
  assert.equal(moved.status.state, 'error');
  const older = LIST.replace('011420Z DEC 26', '301420Z NOV 26');
  const stale = await collectHydropacSource(hydropacSource, fallback, {fetcher: async () => text(older), budget: budget(), now: NOW});
  assert.equal(stale.status.state, 'error');
  assert.equal(stale.items, fallback.items);

  // A spent shared budget stops before any request.
  let requested = 0;
  const deferred = await collectHydropacSource(hydropacSource, fallback, {fetcher: async () => { requested++; return text(LIST); }, budget: {bodyRequests: 0, reserve: async () => { const e = new Error('deferred'); e.name = 'MaritimeBudgetDeferred'; throw e; }, finish() {}}, now: NOW});
  assert.equal(requested, 0);
  assert.equal(deferred.items, fallback.items);
  assert.equal(deferred.hydropacRetry, undefined, 'a spent budget leaves no second request');
});

test('public facts carry no original text and prove the current membership', async () => {
  const record = await collectHydropacSource(hydropacSource, {items: [], status: {...hydropacSource, state: 'pending', checkedAt: null, fetchedAt: null, count: 0, pages: 0, detail: ''}}, {fetcher: async () => text(LIST), budget: budget(), now: NOW});
  const pub = projectHydropacPublicRecord(record, NOW);
  assert.equal(pub.items.length, 27);
  assert.deepEqual(pub.status.collection.entries.map(e => e.url), pub.items.map(n => n.sourceUrl));
  assert.equal(pub.status.collection.listingScopeComplete, true);
  const n = pub.items.find(x => x.id === 'HYDROPAC 3490/2026');
  assert.equal(n.publicProjection, 'facts-only');
  assert.equal(n.sourceCountry, 'US');
  assert.doesNotMatch(n.text, /GUNNERY|BOUND BY|28-15/);
  assert.match(n.text, /射撃訓練/);
  assert.equal(n.navareaEvidence.navarea, 'HYDROPAC');
  // After its own cancellation time the warning keeps no area or times.
  const later = projectHydropacPublicRecord(record, Z('2026-12-31T10:00Z')).items.find(x => x.id === 'HYDROPAC 3490/2026');
  assert.equal(later.cancelled, true);
  assert.deepEqual(later.shapes, []);
  assert.deepEqual(later.validityPeriods, []);
  // A list read with an unreadable header does not claim complete membership.
  const partial = projectHydropacPublicRecord({...record, hydropac: {...record.hydropac, unrecognized: 1}}, NOW);
  assert.equal(partial.status.collection, undefined);
});

test('the active profile adds HYDROPAC to the reviewed regional sources', async () => {
  // regional-31 (Malaysia NTM) keeps every regional-30 source.
  assert.equal(MARITIME_SOURCE_PROFILE, 'regional-31');
  assert.deepEqual(getNavSources().map(s => s.id).slice(0, 30), getNavSources('regional-30').map(s => s.id));
  const ids = getNavSources('regional-30').map(s => s.id);
  assert.equal(ids.length, 30);
  assert.deepEqual(ids.slice(0, 29), getNavSources('regional-29').map(s => s.id));
  assert.equal(ids[29], 'nga-hydropac');

  const db = freshDb();
  const fetcher = async () => text(LIST);
  const data = await refreshNavSource(db, 'nga-hydropac', fetcher, true);
  assert.equal(data.status.state, 'ok');
  const payload = await navPayload(db);
  assert.deepEqual(payload.maritimeContract, {schemaVersion: 1, profile: 'regional-31'});
  assert.equal(payload.sources.length, 31);
  const row = payload.sources.find(s => s.id === 'nga-hydropac');
  assert.equal(row.count, 27);
  assert.equal(row.collection.entries.length, 27);
  const items = payload.items.filter(n => n.sourceId === 'nga-hydropac');
  assert.equal(items.length, 27);
  assert.ok(items.every(n => n.publicProjection === 'facts-only' && n.sourceCountry === 'US' && n.navareaEvidence.navarea === 'HYDROPAC'));
  // A second collection within the admission interval reuses the saved record.
  const again = await refreshNavSource(db, 'nga-hydropac', async () => { throw new Error('not requested'); }, true);
  assert.equal(again.items.length, 27);
});

test('caution advice is not a military exercise; coordinates do not cut the wording', async () => {
  assert.equal(hydropacPurpose('1. DERELICT VESSEL ADRIFT IN 13-00.00N 145-00.00E.\n2. MARINERS ARE ADVISED TO EXERCISE EXTREME CAUTION.'), 'other');
  assert.equal(hydropacPurpose('VESSELS EXERCISE CAUTION IN VICINITY 13-00.00N 145-00.00E.'), 'other');
  assert.equal(hydropacPurpose('VESSELS EXERCISE DUE CAUTION.'), 'other');
  assert.equal(hydropacPurpose('1. GUNNERY EXERCISES 2300Z TO 0900Z DAILY 30 NOV THRU 30 DEC. EXERCISE GREAT CAUTION.'), 'firing');
  assert.equal(hydropacPurpose('NAVAL EXERCISES IN AREA BOUND BY'), 'firing');
  for (const id of ['HYDROPAC 3491/2026', 'HYDROPAC 2426/2026']) assert.deepEqual((await byId(id)).hydropacActivities, ['灯火の異常'], id);
  const pub = projectHydropacPublicRecord({...(await collectHydropacSource(hydropacSource, {items: [], status: {...hydropacSource, state: 'pending', checkedAt: null, fetchedAt: null, count: 0, pages: 0, detail: ''}}, {fetcher: async () => text(LIST), budget: budget(), now: NOW}))}, NOW);
  const light = pub.items.find(n => n.id === 'HYDROPAC 2426/2026');
  assert.equal(light.text, 'HYDROPAC 2426/2026\n海域：BOHOL SEA / PHILIPPINES\n内容：灯火の異常');
  assert.ok(pub.items.every(n => !/確認してください/.test(n.text + n.warnings.join(''))));
});

test('HYDROPAC has its own two-request allowance per two hours', async () => {
  const db = freshDb();
  const first = await admitHydropacCollection(db, NOW);
  assert.equal(first.admitted, true);
  assert.equal(await first.budget.reserve('listing', 1024), 1024);
  await first.budget.reserve('listing', 1024);
  await assert.rejects(first.budget.reserve('listing', 1024), /allowance/);
  await assert.rejects((await admitHydropacCollection(freshDb(), NOW)).budget.reserve('body', 1024), /allowance/);
  assert.equal((await admitHydropacCollection(db, NOW + 3600000)).admitted, false);
  assert.equal((await admitHydropacCollection(db, NOW + 7200000)).admitted, true);
  // The shared NAVAREA/China/Taiwan budget row is not touched.
  assert.equal(await db.prepare("SELECT count(*) AS n FROM reference_cache WHERE id='nav-new-collection:budget:v1'").first('n'), 0);
});

test('stopping HYDROPAC keeps the profile, makes no request and empties the source with proof', async () => {
  assert.equal(hydropacCollectionEnabled({}), true);
  assert.equal(hydropacCollectionEnabled({NGA_HYDROPAC: 'off'}), false);
  assert.equal(hydropacCollectionEnabled({NGA_HYDROPAC: ' OFF '}), false);
  assert.equal(hydropacCollectionEnabled({NGA_HYDROPAC: 'on'}), true);
  const db = freshDb();
  const fetcher = async url => url === HYDROPAC_PRIMARY_URL ? text(LIST) : text('', 404);
  const running = await refreshNavSource(db, 'nga-hydropac', fetcher, true);
  assert.equal(running.items.length, 27);
  await db.prepare("UPDATE nav_sources SET data=json_set(data,'$.status.checkedAt',0) WHERE id='nga-hydropac'").run();
  const saved = process.env.NGA_HYDROPAC;
  process.env.NGA_HYDROPAC = 'off';
  let requested = 0;
  try {
    const stopped = await refreshNavSource(db, 'nga-hydropac', async () => { requested++; return text(LIST); }, true);
    assert.equal(requested, 0);
    assert.equal(stopped.items.length, 0);
    assert.equal(stopped.status.fetchedAt, running.status.fetchedAt, 'the source clock does not go back');
  } finally {
    if (saved === undefined) delete process.env.NGA_HYDROPAC; else process.env.NGA_HYDROPAC = saved;
  }
  const payload = await navPayload(db);
  assert.equal(payload.maritimeContract.profile, 'regional-31');
  assert.equal(payload.sources.length, 31);
  const row = payload.sources.find(s => s.id === 'nga-hydropac');
  assert.equal(row.state, 'partial');
  assert.equal(row.count, 0);
  assert.deepEqual(row.collection.entries, []);
  assert.equal(row.collection.listingScopeComplete, true);
  assert.equal(payload.items.filter(n => n.sourceId === 'nga-hydropac').length, 0);
});

const netError = code => Object.assign(new TypeError('fetch failed'), {cause: Object.assign(new Error('getaddrinfo ' + code), {code})});
const fresh = () => ({items: [], status: {...hydropacSource, state: 'pending', checkedAt: null, fetchedAt: null, count: 0, pages: 0, detail: ''}});
async function collection(answers, previous = fresh()) {
  const calls = [], b = budget();
  const fetcher = async url => { calls.push(url === HYDROPAC_PRIMARY_URL ? 'primary' : 'fallback'); const a = answers.shift(); if (a instanceof Error) throw a; return a(); };
  const first = await collectHydropacSource(hydropacSource, previous, {fetcher, budget: b, now: NOW});
  const record = await retryHydropacSource(hydropacSource, first, {fetcher, now: NOW + HYDROPAC_RETRY_DELAY_MS});
  return {first, record, calls, reserved: b.used()};
}

test('after an answer that is not the list, the second request goes to the other address', async () => {
  assert.equal(HYDROPAC_RETRY_DELAY_MS, 5 * 60000);
  for (const answer of [() => text('<html>down</html>', 503, 'text/html'), () => text('<!DOCTYPE html><html><body>maintenance</body></html>'), () => text('', 404)]) {
    const r = await collection([answer, () => text(LIST)]);
    assert.deepEqual(r.calls, ['primary', 'fallback']);
    assert.equal(r.reserved, 1);
    assert.equal(r.record.status.state, 'ok');
    assert.equal(r.record.hydropac.url, HYDROPAC_FALLBACK_URL);
  }
});

test('after a network failure, the second request goes to the address that answered last', async () => {
  for (const failure of [netError('EAI_AGAIN'), new TypeError('fetch failed'), Object.assign(new Error('aborted'), {name: 'TimeoutError'})]) {
    const r = await collection([failure, () => text(LIST)]);
    assert.deepEqual(r.calls, ['primary', 'primary'], 'no answer yet: the published address');
    assert.equal(r.record.status.state, 'ok');
  }
  // The fallback answered last time: both requests go there.
  const ok = (await collection([() => text('', 503), () => text(LIST)])).record;
  const r = await collection([netError('EAI_AGAIN'), () => text(LIST)], ok);
  assert.deepEqual(r.calls, ['fallback', 'fallback']);
  assert.equal(r.record.hydropac.url, HYDROPAC_FALLBACK_URL);
  // Two requests at most: a failed second request ends the collection.
  const both = await collection([netError('EAI_AGAIN'), netError('EAI_AGAIN'), () => text(LIST)], ok);
  assert.deepEqual(both.calls, ['fallback', 'fallback']);
  assert.equal(both.record.status.state, 'error');
  assert.equal(both.record.hydropacRetry, undefined);
  assert.match(both.record.status.detail, /5分後/);
  assert.equal(both.record.items, ok.items, 'the previous record is kept');
});

test('a second request is made once, only in the collection that recorded it', async () => {
  const {first} = await collection([netError('EAI_AGAIN'), netError('EAI_AGAIN')]);
  let requested = 0;
  const stale = await retryHydropacSource(hydropacSource, {...first, hydropacRetry: {...first.hydropacRetry, at: NOW - 60 * 60000}}, {fetcher: async () => { requested++; return text(LIST); }, now: NOW});
  assert.equal(requested, 0);
  assert.equal(stale.hydropacRetry, undefined);
  const none = await retryHydropacSource(hydropacSource, (await collection([() => text(LIST)])).record, {fetcher: async () => { requested++; return text(LIST); }, now: NOW});
  assert.equal(requested, 0);
  assert.equal(none.status.state, 'ok');
});

test('the collector makes the second request after the other sources, five minutes on, inside the deadline', async () => {
  const db = freshDb();
  let clock = Date.now();
  const calls = [];
  const fetcher = async url => { calls.push(url); return calls.length === 1 ? Promise.reject(netError('EAI_AGAIN')) : text(LIST); };
  const first = await refreshNavSource(db, 'nga-hydropac', fetcher, true);
  assert.equal(first.status.state, 'error');
  assert.equal(calls.length, 1);
  clock += 60000; // the other sources took a minute
  const waits = [];
  const done = await finishPendingHydropac(db, fetcher, {deadline: clock + 40 * 60000, clock: () => clock, pause: async ms => { waits.push(ms); clock += ms; }});
  assert.ok(Math.abs(waits[0] - 4 * 60000) < 5000, 'waits until five minutes after the first request');
  assert.equal(calls.length, 2);
  assert.equal(done.status.state, 'ok');
  assert.equal(done.items.length, 27);
  assert.equal(await finishPendingHydropac(db, fetcher, {deadline: clock + 40 * 60000, clock: () => clock}), null, 'nothing left to do');

  // Too close to the deadline: no second request, and the pending note is cleared.
  const db2 = freshDb();
  const calls2 = [];
  await refreshNavSource(db2, 'nga-hydropac', async url => { calls2.push(url); throw netError('EAI_AGAIN'); }, true);
  const t = Date.now();
  const skipped = await finishPendingHydropac(db2, async () => { calls2.push('x'); return text(LIST); }, {deadline: t + 3 * 60000, clock: () => t, pause: async () => { throw Error('no wait'); }});
  assert.equal(calls2.length, 1);
  assert.equal(skipped.hydropacRetry, undefined);
  assert.doesNotMatch(skipped.status.detail, /もう一度/);
});

test('failed requests are recorded for the operators, not in the public wording', async () => {
  const page = '<html><head><title>Service Unavailable</title></head><body>maintenance</body></html>';
  const fresh = {items: [], status: {...hydropacSource, state: 'pending', checkedAt: null, fetchedAt: null, count: 0, pages: 0, detail: ''}};
  const answers = [() => text(page, 503, 'text/html'), () => text('HYDROPAC IN FORCE AS OF 011420Z DEC 26.\n\nNothing here.')];
  const fetcher = async () => answers.shift()();
  const first = await collectHydropacSource(hydropacSource, fresh, {fetcher, budget: budget(), now: NOW});
  const done = await retryHydropacSource(hydropacSource, first, {fetcher, now: NOW + HYDROPAC_RETRY_DELAY_MS});
  assert.equal(done.status.state, 'error');
  const [a, b] = done.hydropacFailures;
  assert.deepEqual({...a, at: 0}, {at: 0, url: 'primary', status: 503, contentType: 'text/html', bytes: null, location: null, head: page.slice(0, 200), check: 'status'});
  assert.equal(b.url, 'fallback');
  assert.equal(b.status, 200);
  assert.equal(b.head, 'HYDROPAC IN FORCE AS OF 011420Z DEC 26. Nothing here.');
  assert.equal(b.check, 'list: HYDROPAC list has no warnings');
  assert.doesNotMatch(done.status.detail, /title|HYDROPAC IN FORCE|list:/);
  const db = freshDb();
  await db.prepare('INSERT INTO nav_sources (id, data) VALUES (?, ?)').bind('nga-hydropac', JSON.stringify(done)).run();
  const payload = await navPayload(db);
  assert.doesNotMatch(JSON.stringify(payload), /Service Unavailable|hydropacFailures/, 'nothing of it reaches the public data');
  // A connection failure is recorded too, without a body.
  const net = await collectHydropacSource(hydropacSource, fresh, {fetcher: async () => { throw Object.assign(new TypeError('fetch failed'), {cause: {code: 'EAI_AGAIN'}}); }, budget: budget(), now: NOW});
  assert.deepEqual({...net.hydropacFailures[0], at: 0}, {at: 0, url: 'primary', status: null, contentType: null, bytes: null, location: null, head: null, check: 'connect: EAI_AGAIN'});
});

// The list as NGA writes it since 2026-12-03: the in-force time and the issue
// times have no year, and the subscription notice follows on the same line.
const NO_YEAR = LIST
  .replace('HYDROPAC IN FORCE AS OF 011420Z DEC 26.\n\nTo receive', 'HYDROPAC IN FORCE AS OF 011420Z DEC. To receive')
  .replace(/^(\d{6}Z (?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)) \d{2}$/gm, '$1');

test('the list without years reads the same as with them', async () => {
  assert.match(NO_YEAR.split('\n')[1], /^HYDROPAC IN FORCE AS OF 011420Z DEC\. To receive Broadcast/);
  assert.ok(!/^\d{6}Z [A-Z]{3} \d{2}$/m.test(NO_YEAR), 'no issue line keeps a year');
  assert.throws(() => splitHydropacList(NO_YEAR), /in-force time/, 'no year and no fetch time: not read');
  const fetchedAt = Date.parse('2026-12-01T15:00:00Z');
  const a = splitHydropacList(NO_YEAR, {fetchedAt}), b = splitHydropacList(LIST);
  assert.equal(a.asOf, b.asOf);
  assert.equal(a.warnings.length, 162);
  assert.deepEqual(a.warnings.map(w => [w.number, w.year, w.dtg]), b.warnings.map(w => [w.number, w.year, w.dtg]), 'issue years come from the warning numbers');
  const x = await parseHydropacList(NO_YEAR, {listUrl: HYDROPAC_PRIMARY_URL, fetchedAt, now: fetchedAt});
  const y = await parseHydropacList(LIST, {listUrl: HYDROPAC_PRIMARY_URL, fetchedAt, now: fetchedAt});
  assert.equal(x.items.length, 27);
  assert.deepEqual(x.items.map(n => [n.id, n.issued, n.validityPeriods, n.navareaEvidence.cancellationEffects]), y.items.map(n => [n.id, n.issued, n.validityPeriods, n.navareaEvidence.cancellationEffects]));
});

test('in-force times without a year: nearest to the fetch, never more than a day ahead', () => {
  const at = s => Date.parse(s);
  const list = (asOf, n = '1/27') => `HYDROPAC IN FORCE AS OF ${asOf}. To receive Broadcast Warning messages via email.\n\n010101Z JAN\nHYDROPAC ${n}.\nNORTH PACIFIC.\nLIGHT 13-56.81N 124-21.29E UNLIT.\n`;
  // Across the new year: early January, a December time is last year's.
  assert.equal(splitHydropacList(list('311420Z DEC'), {fetchedAt: at('2027-01-02T03:00:00Z')}).asOf, at('2026-12-31T14:20:00Z'));
  assert.equal(splitHydropacList(list('011420Z JAN'), {fetchedAt: at('2027-01-01T15:00:00Z')}).asOf, at('2027-01-01T14:20:00Z'));
  // Up to a day ahead of the fetch (clocks differ) is accepted; more is refused.
  assert.equal(splitHydropacList(list('031535Z DEC'), {fetchedAt: at('2026-12-03T10:00:00Z')}).asOf, at('2026-12-03T15:35:00Z'));
  assert.throws(() => splitHydropacList(list('051200Z DEC'), {fetchedAt: at('2026-12-03T10:00:00Z')}), /in-force time/);
  // A written year is used as before.
  assert.equal(splitHydropacList(list('031535Z DEC 26'), {fetchedAt: at('2027-06-01T00:00:00Z')}).asOf, at('2026-12-03T15:35:00Z'));
  // An issue time without a year takes the year of the warning's number.
  assert.equal(splitHydropacList(list('011420Z JAN', '1/27'), {fetchedAt: at('2027-01-01T15:00:00Z')}).warnings[0].dtg, '010101Z JAN 27');
});
