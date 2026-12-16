// The replayed source items against the archive's first points
// (history/replay-overlap.mjs). The history checkout holds the 43 fixture rows
// (tests/fixtures/history-replay); the archive is made here: two points whose
// aviation items start as the replay of those rows and are then changed, one
// change for each kind of difference the report names.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {
  FIELDS, RULE_VALUES, namedLocations, shapeDifference, textDifference, archiveSide, replayAtTimes, compareItems, historyFacts, assertReadFor,
  timesOf, ruleSets, ranking, archivePoints, overlap, parseArgs, seriesOf, seriesOver,
} from '../history/replay-overlap.mjs';
import {PARTIAL_DAYS, replayFacts, replayRange} from '../history/replay-plan.mjs';
import {RULES, buildIndex, replayAt, noticeText} from '../history/replay-src.mjs';
import {record} from '../archive/store.mjs';
import {batchCodes} from '../site/lib/locations.ts';
import {T, HOUR, tmp, rows, historyDir} from './history-replay-world.mjs';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const clone = (v) => JSON.parse(JSON.stringify(v));
const row = (seq) => rows.find((r) => r.SEQ === seq);
const keyed = (items) => new Map(items.map((i) => [`${i.location}|${i.id}`, i]));

// Point 1: built 05:14, RJJJ fetched at 01:00 (before U1690/24 cancelled
// U1678/24 at 01:16), the others at 03:00, UHPP not fetched (an error).
const P1 = {buildAt: T('2024-06-01T05:14:34Z'), at: T('2024-06-01T03:00:00Z'), rjjj: T('2024-06-01T01:00:00Z')};
// Point 2: everything fetched at 11:00; EST ends passed for X2873/24,
// B0381/24 and B1982/24, which the published list (here) does not hold.
const P2 = {buildAt: T('2024-08-05T13:14:34Z'), at: T('2024-08-05T11:00:00Z')};

const timesFor = (p) => new Map(batchCodes.filter((c) => c !== 'UHPP').map((c) => [c, c === 'RJJJ' && p.rjjj ? p.rjjj : p.at]));
const statuses = (p) => batchCodes.map((code) => code === 'UHPP'
  ? {code, fetchedAt: null, checkedAt: p.at, count: null, state: 'error', error: 'FAA中継サービスが取得エラーを返しました。'}
  : {code, fetchedAt: timesFor(p).get(code), checkedAt: timesFor(p).get(code), count: 0, state: 'ok', error: null});
const made = (id, location, text, issued, extra = {}) => ({id, location, text, cancelled: false, issued, start: issued, end: issued + 30 * 24 * HOUR, permanent: false, purpose: 'other', shapes: [], warnings: [], ...extra});

function point1Items() {
  const base = buildIndex(rows);
  const items = keyed(clone(replayAtTimes(base, timesFor(P1)).items));
  items.delete('RJJJ|X2265/24'); // issued 38 minutes before RJJJ was fetched: replay only, recent
  const a2896 = items.get('UHWW|A2896/24');
  a2896.end += HOUR; // an end that differs
  a2896.text = a2896.text.replace('\r\n', ' \r\n'); // and a text that differs in white space only
  const e2015 = items.get('RKRR|E2015/24'); // the compiler kept the FAA geometry
  e2015.shapes = e2015.shapes.map((s) => ({...s, points: s.points.map(([la, lo]) => [la + 0.01, lo]), provenance: 'provider'}));
  const b0381 = items.get('RPHI|B0381/24'); // published part by part
  items.delete('RPHI|B0381/24');
  items.set('x1', {...b0381, id: 'B0381/24A02', text: noticeText(row('12480190').FULL_TEXT).text});
  const a4069 = items.get('ZSHA|A4069/23');
  items.set('ZSHA|A4069/23', {...a4069, id: 'A9999/23'}); // the same text under another id
  items.set('x2', {...a4069, location: 'ZBPE'}); // filed under ZSHA in the rows, whose A) names ZBPE too (filedElsewhere)
  items.set('x3', clone(replayAt(base, T('2023-12-25T11:00:00Z')).items.find((i) => i.id === 'L5452/23'))); // cancelled in the rows (L1229/24)
  items.set('x4', clone(replayAt(base, T('2024-06-05T05:00:00Z')).items.find((i) => i.id === 'E2171/24'))); // issued after P in the rows
  items.set('x5', made('A0001/23', 'RJJJ', 'A0001/23 NOTAMN\r\nQ)RJJJ/QWELW/IV/BO/W/000/050/3500N13500E005\r\nA)RJJJ B)2301050000 C)PERM\r\nE)OLD', T('2023-01-05T00:00:00Z'), {permanent: true, end: null}));
  items.set('x6', made('W0001/24', 'RJJJ', 'W0001/24 NOTAMN\r\nQ)RJJJ/QWELW/IV/BO/W/000/050/3500N13500E005\r\nA)RJJJ B)2405200300 C)2406200300\r\nE)ON A DAY NOT READ', T('2024-05-20T03:00:00Z')));
  items.set('x7', made('W0002/24', 'RJJJ', 'W0002/24 NOTAMN\r\nQ)RJJJ/QWELW/IV/BO/W/000/050/3500N13500E005\r\nA)RJJJ B)2405210300 C)2406210300\r\nE)NOT IN THE ROWS', T('2024-05-21T03:00:00Z')));
  items.set('x8', made('K0001/24', 'RJJJ', 'K0001/24 NOTAMN\r\nQ)RJJJ/QKKKK/K/K/K/000/999/3500N13500E999\r\nA)RJJJ B)2405210300 C)2406210300\r\nE)CHECKLIST', T('2024-05-21T03:00:00Z')));
  items.set('x9', made('SWUU 1713', 'UHSS', 'SWUU 1713 UHSS 06010300\r\nR)RWY DRY', T('2024-06-01T03:00:00Z')));
  items.set('x10', made('A0002/24', 'UHPP', 'A0002/24 NOTAMN\r\nE)AT A LOCATION NOT FETCHED', T('2024-05-25T00:00:00Z')));
  return [...items.values()];
}
function point2Items() {
  return clone(replayAtTimes(buildIndex(rows, {estAfterEnd: 'end'}), timesFor(P2)).items);
}
const snapshot = (p, items) => ({schemaVersion: 1, buildAt: new Date(p.buildAt).toISOString(), fixedSnapshot: true,
  aviation: {items, searched: batchCodes, statuses: statuses(p), errors: [], fetchedAt: p.rjjj ?? p.at, newestFetchedAt: p.at, incomplete: true, stale: true, refreshMinutes: 60, environment: 'production', source: 'FAA NMS API'},
  maritime: {items: []}});

function archiveDir(points = [[P1, point1Items()], [P2, point2Items()]]) {
  const dir = tmp('replay-overlap-archive-');
  for (const [p, items] of points) {
    const bytes = Buffer.from(JSON.stringify(snapshot(p, items)), 'utf8');
    const hash = sha256(bytes);
    const r = record(dir, {manifest: {schemaVersion: 1, sha256: hash, buildAt: new Date(p.buildAt).toISOString(), file: `snapshot-${hash.slice(0, 16)}.json`}, bytes});
    assert.ok(r.recorded);
  }
  return dir;
}
// A row of A4069/23 filed under ZSHA whose A) names ZBPE as well (for the
// reasons only, not replayed).
const filedElsewhere = {...row('12323287'), SEQ: '19999999', FULL_TEXT: row('12323287').FULL_TEXT.replace(/A\)\s*ZSHA/, 'A)ZSHA ZBPE')};
const history = (o = {}) => historyDir({first: '2023-12-18', last: '2025-06-24', skip: ['2024-05-20'], ...o});

test('shapes: the same, the FAA geometry kept, on one side, other kinds, other points', () => {
  const poly = {kind: 'polygon', points: [[35, 135], [35.1, 135], [35, 135.1], [35, 135]], provenance: 'text'};
  const point = {kind: 'point', points: [[35, 135]], provenance: 'text'};
  assert.equal(shapeDifference([poly], [{...poly, provenance: undefined, inferredClose: false}]), null, 'provenance and flags are not compared');
  assert.equal(shapeDifference([poly, point], [point, poly]), null, 'nor the order');
  assert.equal(shapeDifference([{...poly, points: [[35.0000000001, 135], ...poly.points.slice(1)]}], [poly]), null, 'nor below 1e-6');
  assert.equal(shapeDifference([{...poly, provenance: 'provider'}, point], [point]), 'archive-provider');
  assert.equal(shapeDifference([poly], []), 'archive-only');
  assert.equal(shapeDifference([], [poly]), 'replay-only');
  assert.equal(shapeDifference([point], [poly]), 'kinds');
  assert.equal(shapeDifference([{kind: 'circle', points: [[35, 135]], radius: 1000}], [{kind: 'circle', points: [[35, 135]], radius: 1852}]), 'points');
  assert.equal(shapeDifference(undefined, undefined), null);
});

test('the locations an A) field names', () => {
  assert.deepEqual(namedLocations('(A1/24 NOTAMN\r\nQ)ZSHA/QWELW\r\nA)ZSHA ZBPE ZYSH B)2401010000 C)PERM'), ['ZSHA', 'ZBPE', 'ZYSH']);
  assert.deepEqual(namedLocations('A1/24 NOTAMN\nA) RJSM\nB) 2401010000'), ['RJSM']);
  assert.deepEqual(namedLocations('A1/24 NOTAMN\nE)NO A FIELD'), []);
});

test('texts: where they first differ, and whether only in white space', () => {
  const d = textDifference('A1/24 NOTAMN\r\nE)ONE', 'A1/24 NOTAMN\r\nE)TWO', 5);
  assert.deepEqual(d, {offset: 16, archive: 'N\r\nE)ONE', replay: 'N\r\nE)TWO', whitespaceOnly: false});
  assert.equal(textDifference('A  B\r\nC', 'A B\nC').whitespaceOnly, true);
  assert.deepEqual(FIELDS, ['text', 'issued', 'start', 'end', 'permanent', 'cancelled']);
});

test('each location at its own fetch time; with one time for all, replayAt itself', () => {
  const index = buildIndex(rows);
  const one = new Map(batchCodes.map((c) => [c, P1.at]));
  assert.deepEqual(replayAtTimes(index, one), replayAt(index, P1.at));
  const own = replayAtTimes(index, timesFor(P1));
  const ids = (p, loc) => p.items.filter((i) => i.location === loc).map((i) => i.id).sort();
  assert.deepEqual(ids(own, 'RJJJ'), ['U1678/24', 'X2265/24'], 'RJJJ at 01:00: before the NOTAMC U1690/24');
  assert.deepEqual(ids(replayAt(index, P1.at), 'RJJJ'), ['U1690/24', 'X2265/24']);
  assert.deepEqual(ids(own, 'ZSHA'), ['A4069/23']);
  assert.equal(own.statuses.find((s) => s.code === 'RJJJ').fetchedAt, P1.rjjj);
  assert.equal(own.statuses.length, batchCodes.length - 1);
  assert.equal(own.source, replayAt(index, P1.at).source);
});

test('the archive side: items, and the fetch times of the locations fetched', () => {
  const side = archiveSide(snapshot(P1, []));
  assert.equal(side.buildAt, P1.buildAt);
  assert.deepEqual(side.skipped, ['UHPP']);
  assert.equal(side.fetched.get('RJJJ'), P1.rjjj);
  assert.equal(timesOf(side).get('RKRR'), P1.at);
  assert.equal(timesOf(side, 'build').get('RJJJ'), P1.buildAt);
  assert.ok(!timesOf(side).has('UHPP'));
  assert.throws(() => timesOf(side, 'now'), /fetched or build/);
  assert.throws(() => archiveSide({buildAt: 'x', aviation: {items: []}}), /buildAt/);
  assert.throws(() => archiveSide({buildAt: '2024-06-01T00:00:00Z'}), /aviation items/);
});

test('one point: every kind of difference with its reason', () => {
  const {dir, state} = history();
  const h = historyFacts(state);
  assert.deepEqual(h.missing, [{from: T('2024-05-20T00:00:00Z'), to: T('2024-05-21T00:00:00Z')}]);
  const index = buildIndex(rows), times = timesFor(P1);
  const replay = replayAtTimes(index, times).items;
  assert.notEqual(filedElsewhere.FULL_TEXT, row('12323287').FULL_TEXT);
  const r = compareItems({archive: point1Items(), replay, times, index, rows: [...rows, filedElsewhere], history: h, examples: 2});
  assert.deepEqual(r.archive, {items: 13, duplicates: 0}, 'UHPP, not fetched, is left out');
  assert.deepEqual(r.replay, {items: 6, duplicates: 0});
  assert.equal(r.both, 3);
  assert.deepEqual(r.onlyArchive.reasons, {
    multipart: 1, 'other-location': 1, removed: 1, 'issued-later': 1, 'before-history': 1, 'missing-day': 1, qkkkk: 1, 'not-in-rows': 1, 'not-notam': 1,
  });
  assert.equal(r.onlyArchive.count, 9);
  assert.deepEqual(r.onlyArchive.examples.removed, [{location: 'RJNK', id: 'L5452/23', issued: '2023-12-22T01:19:00.000Z', start: '2023-12-22T01:19:00.000Z', end: 'PERM', at: '2024-06-01T03:00:00.000Z', also: []}]);
  assert.deepEqual(r.onlyArchive.also, {qkkkk: 1});
  assert.deepEqual(r.onlyArchive.examples.multipart.map((e) => [e.id, e.also]), [['B0381/24A02', ['qkkkk']]]);
  // The series of the published notices on their side only, by location and main reason.
  assert.deepEqual(r.onlyArchive.series, {
    RJJJ: {A: {'before-history': 1}, K: {qkkkk: 1}, W: {'missing-day': 1, 'not-in-rows': 1}}, RJNK: {L: {removed: 1}}, RKRR: {E: {'issued-later': 1}},
    RPHI: {B: {multipart: 1}}, UHSS: {'?': {'not-notam': 1}}, ZBPE: {A: {'other-location': 1}},
  });
  // B0381/24 is past its EST (2024-03-01): the time comes before the parts.
  assert.deepEqual(r.onlyReplay.reasons, {recent: 1, 'est-past': 1});
  assert.deepEqual(r.onlyReplay.examples['est-past'].map((e) => [e.id, e.also]), [['B0381/24', ['missing-day', 'multipart', 'qkkkk']]]);
  assert.equal(r.onlyReplay.examples.recent[0].at, '2024-06-01T01:00:00.000Z', 'RJJJ is compared at its own fetch time');
  assert.deepEqual(r.otherId, {count: 1, examples: [{location: 'ZSHA', archive: 'A9999/23', replay: 'A4069/23'}]});
  assert.equal(r.differ.count, 1);
  assert.deepEqual(r.differ.fields, {'text-whitespace': 1, end: 1});
  assert.deepEqual(r.differ.examples.end, [{location: 'UHWW', id: 'A2896/24', archive: '2024-09-01T00:59:00.000Z', replay: '2024-08-31T23:59:00.000Z'}]);
  assert.equal(r.differ.examples['text-whitespace'][0].whitespaceOnly, true);
  assert.deepEqual(r.shapes.reasons, {'archive-provider': 1});
  assert.deepEqual([r.shapes.same, r.shapes.differ, r.shapes.archiveProvider], [2, 1, 1]);
  assert.equal(r.distance, 9 + 2 + 1 + 1);
});

test('at the build time instead: cancelled in the rows, and the NOTAMC on the replay side', () => {
  const {state} = history();
  const index = buildIndex(rows), times = new Map([...timesFor(P1).keys()].map((c) => [c, P1.buildAt]));
  const r = compareItems({archive: point1Items(), replay: replayAtTimes(index, times).items, times, index, rows, history: historyFacts(state)});
  assert.equal(r.onlyArchive.examples.removed.some((e) => e.id === 'U1678/24'), true);
  assert.equal(r.onlyReplay.reasons.notamc, 1);
  assert.equal(r.onlyReplay.examples.notamc[0].id, 'U1690/24');
});

test('rule sets: the base, each --try, and --try all', () => {
  const sets = ruleSets({}, ['all']);
  assert.deepEqual(sets.map((s) => s.changed), [{}, {estAfterEnd: 'end'}, {multipart: 'separate'}, {letterless: 'keep'}]);
  assert.deepEqual(sets[0].rules, RULES);
  assert.deepEqual(ruleSets({multipart: 'separate'}, ['multipart=merge,letterless=keep', 'multipart=separate']).map((s) => s.changed),
    [{multipart: 'separate'}, {multipart: 'merge', letterless: 'keep'}], 'a set equal to one before is left out');
  assert.equal(ruleSets({}, ['notamcListMs=3600000'])[1].rules.notamcListMs, 3600000);
  assert.throws(() => ruleSets({}, ['estAfterEnd=never']), /cannot be/);
  assert.throws(() => ruleSets({}, ['letterles=keep']), /Unknown rule/);
  assert.deepEqual(Object.keys(RULE_VALUES).sort(), Object.keys(RULES).filter((k) => k !== 'notamcListMs').sort());
  for (const [k, v] of Object.entries(RULE_VALUES)) assert.ok(v.includes(RULES[k]));
});

test('two points, four rule sets: the EST rule the published list follows comes first', () => {
  const {dir} = history();
  const out = overlap({historyDir: dir, archiveDir: archiveDir(), tries: ['all'], examples: 1});
  assert.deepEqual(out.points.map((p) => p.buildAt), ['2024-06-01T05:14:34.000Z', '2024-08-05T13:14:34.000Z']);
  assert.deepEqual([out.points[0].from, out.points[0].to, out.points[0].locations, out.points[0].notFetched], ['2024-06-01T01:00:00.000Z', '2024-06-01T03:00:00.000Z', 79, ['UHPP']]);
  assert.equal(out.points[0].variants[0].distance, 13);
  // B0381/24, published part by part at the first point, is past its EST here:
  // the time decides the main reason, the parts are also listed.
  assert.deepEqual(out.points[1].variants[0].onlyReplay.reasons, {'est-past': 3});
  // Not multipart here: the published list of this point does not have B0381/24 under any id.
  assert.deepEqual(out.points[1].variants[0].onlyReplay.also, {'missing-day': 1, qkkkk: 2});
  assert.equal(out.points[0].partial, true, `within ${PARTIAL_DAYS} days of the first day`);
  assert.equal(out.history.partialUntil, '2024-06-15T00:00:00.000Z');
  // Over both points, each published notice on its side only counted once (base rules).
  assert.deepEqual(out.onlyArchiveSeries, seriesOver(out.points));
  assert.deepEqual(out.onlyArchiveSeries.RJJJ, {A: {'before-history': 1}, K: {qkkkk: 1}, W: {'missing-day': 1, 'not-in-rows': 1}});
  assert.deepEqual(Object.keys(out.points[0].variants[0].onlyArchive), ['count', 'reasons', 'also', 'examples', 'series'], 'the keys are not in the JSON');
  assert.equal(out.points[1].variants[1].distance, 0, 'estAfterEnd=end gives the second point exactly');
  assert.deepEqual(out.ranking.map((v) => [v.rules, v.distance]), [
    [{estAfterEnd: 'end'}, 12], [{}, 16], [{multipart: 'separate'}, 16], [{letterless: 'keep'}, 16]]);
  assert.deepEqual(Object.keys(out.ranking[0]), ['rules', 'distance', 'onlyArchive', 'onlyReplay', 'otherId', 'differ', 'whitespaceOnly', 'shapesDiffer']);
  assert.equal(out.history.readTo, '2025-06-25T00:00:00.000Z');
  assert.deepEqual(out.history.missing, [['2024-05-20T00:00:00.000Z', '2024-05-21T00:00:00.000Z']]);
  assert.deepEqual(out.history.atFront, []);
  assert.deepEqual(ranking([]), []);
});

test('only points the rows are read far enough for', () => {
  const {dir, state} = history({last: '2024-06-01'});
  const archive = archiveDir();
  const h = historyFacts(state);
  assert.deepEqual(archivePoints(archive, h).map((p) => p.buildAt), ['2024-06-01T05:14:34.000Z'], 'the second point is after the rows read');
  assert.deepEqual(archivePoints(archive, h, [T('2024-08-06T00:00:00Z')]).map((p) => p.buildAt), ['2024-08-05T13:14:34.000Z']);
  assert.throws(() => archivePoints(archive, h, [T('2024-05-01T00:00:00Z')]), /no point at or before/);
  assert.throws(() => overlap({historyDir: dir, archiveDir: archive, at: [T('2024-08-06T00:00:00Z')]}), /read to 2024-06-02T00:00:00.000Z; comparing at 2024-08-05T11:00:00.000Z/);
  assert.throws(() => assertReadFor(h, new Map([['RJJJ', T('2024-06-01T18:01:00Z')]])), /needs the rows to 2024-06-02T00:01/);
  assertReadFor(h, new Map([['RJJJ', T('2024-06-01T18:00:00Z')]]));
  const early = historyFacts({firstDay: '2024-05-30', days: {'2024-05-30': {}}});
  assert.throws(() => archivePoints(archive, early), /No archive point before the rows read/);
  assert.throws(() => historyFacts({days: {}}), /no day read/);
});

test('the command line', () => {
  assert.throws(() => parseArgs(['--history', 'h']), /Usage/);
  assert.throws(() => parseArgs(['--history', 'h', '--archive', 'a', '--time', 'now']), /fetched or build/);
  assert.throws(() => parseArgs(['--history', 'h', '--archive', 'a', '--try', 'multipart=both']), /cannot be/);
  assert.throws(() => parseArgs(['--history', 'h', '--archive', 'a', '--at', 'yesterday']), /ISO time/);
  assert.deepEqual(parseArgs(['--history', 'h', '--archive', 'a', '--rule', 'estAfterEnd=end', '--try', 'all', '--time', 'build', '--examples', '0']),
    {at: [], mode: 'build', base: {estAfterEnd: 'end'}, tries: ['all'], examples: 0, historyDir: 'h', archiveDir: 'a'});
  const {dir} = history();
  const archive = archiveDir();
  const cli = path.join(import.meta.dirname, '..', 'history', 'replay-overlap.mjs');
  const run = (args) => spawnSync(process.execPath, ['--no-warnings', '--experimental-transform-types', '--import', './runtime/register.mjs', cli, ...args],
    {cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8'});
  const ok = run(['--history', dir, '--archive', archive, '--rule', 'estAfterEnd=end', '--try', 'estAfterEnd=keep', '--at', '2024-08-05T23:00:00Z']);
  assert.equal(ok.status, 0, ok.stderr);
  const out = JSON.parse(ok.stdout);
  assert.deepEqual(out.ranking.map((v) => [v.rules, v.distance]), [[{estAfterEnd: 'end'}, 0], [{estAfterEnd: 'keep'}, 3]]);
  assert.match(ok.stderr, /43 rows of \d+ days; 1 archive points; 2 rule sets/);
  assert.match(ok.stderr, /2024-08-05T13:14:34.000Z: rebuilt, sha256 matches/);
  const bad = run(['--history', dir]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Usage/);
});

test('the other reasons: a row left out, ended, a NOTAMC ended, an EST ended; an EST past before the parts, not started, a checklist, none known', () => {
  const {state} = history({skip: []});
  const h = historyFacts(state), index = buildIndex(rows);
  const at = T('2024-05-28T12:00:00Z'), times = new Map(batchCodes.map((c) => [c, at]));
  const archive = [
    made('0573/23', 'RJNK', '0573/23 NOTAMN\r\nE)WITHOUT A LETTER', T('2023-12-22T01:19:00Z')),
    made('A4108/23', 'ZWUQ', 'A4108/23 NOTAMN\r\nE)ENDED', T('2023-12-29T03:09:00Z')),
    made('P0258/24', 'RJJJ', 'P0258/24 NOTAMC P0256/24\r\nE)CANCELLED', T('2024-01-14T06:43:00Z')),
  ];
  const r = compareItems({archive, replay: replayAt(index, at).items, times, index, rows, history: h, examples: 5});
  assert.deepEqual(r.onlyArchive.reasons, {'row-skipped:letterless': 1, ended: 1, 'notamc-ended': 1});
  assert.deepEqual(r.onlyReplay.reasons, {'not-started': 1, qkkkk: 1, 'est-past': 1, other: 2});
  assert.deepEqual(r.onlyReplay.examples['not-started'].map((e) => e.id), ['E2015/24']);
  // A multipart checklist past its EST whose number the published list does
  // not have (as RCAA U0280/26 and RKRR E1075/26 in the trial run): est-past,
  // and not multipart (the published list numbers no part of it otherwise).
  assert.deepEqual(r.onlyReplay.examples['est-past'].map((e) => [e.id, e.also]), [['B0381/24', ['qkkkk']]]);
  assert.deepEqual(r.onlyReplay.examples.other.map((e) => e.id).sort(), ['A2896/24', 'A4069/23']);
  // An EST end passed: on the list by the rule the rows were replayed with ('keep'), off by 'end'.
  const p2 = new Map(batchCodes.map((c) => [c, P2.at]));
  const kept = replayAt(index, P2.at).items, ended = buildIndex(rows, {estAfterEnd: 'end'});
  const e = compareItems({archive: kept, replay: replayAt(ended, P2.at).items, times: p2, index: ended, rows, history: h, rules: {estAfterEnd: 'end'}});
  assert.deepEqual(e.onlyArchive.reasons, {'est-ended': 3});
  assert.deepEqual(e.onlyArchive.examples['est-ended'].map((x) => x.id).sort(), ['B0381/24', 'B1982/24', 'X2873/24']);
  assert.equal(e.onlyReplay.count, 0);
});

test('a notice issued just before P whose B) is still to come: recent, not "not started"', () => {
  const {state} = history({skip: []});
  const h = historyFacts(state), index = buildIndex(rows);
  // E2015/24: issued 2024-05-27 09:30, B) 2024-05-29 01:45.
  const at = T('2024-05-27T10:30:00Z'), times = new Map(batchCodes.map((c) => [c, at]));
  const replay = replayAt(index, at).items.filter((i) => i.id === 'E2015/24');
  const r = compareItems({archive: [], replay, times, index, rows, history: h});
  assert.deepEqual(r.onlyReplay.reasons, {recent: 1});
  assert.deepEqual(r.onlyReplay.also, {'not-started': 1});
  assert.deepEqual(r.onlyReplay.examples.recent[0].also, ['not-started']);
});

test('days not read or read at the front: missing-day on both sides', () => {
  const {state} = history();
  state.days['2024-05-01'].atFront = '2026-12-11T00:00:00.000Z';
  const h = historyFacts(state);
  assert.deepEqual(h.atFront, [{from: T('2024-05-01T00:00:00Z'), to: T('2024-05-02T00:00:00Z')}]);
  assert.deepEqual(h.gaps, [...h.atFront, ...h.missing], 'both, oldest first');
  const index = buildIndex(rows), at = T('2024-05-28T12:00:00Z'), times = new Map(batchCodes.map((c) => [c, at]));
  const archive = [made('W0003/24', 'RJJJ', 'W0003/24 NOTAMN\r\nQ)RJJJ/QWELW/IV/BO/W/000/050/3500N13500E005\r\nA)RJJJ B)2405010300 C)2406010300\r\nE)ON A DAY READ AT THE FRONT', T('2024-05-01T03:00:00Z'))];
  const replay = replayAt(index, at).items.filter((i) => ['X1693/24', 'A2896/24', 'A0323/24'].includes(i.id) || i.id === 'E2015/24');
  const r = compareItems({archive, replay, times, index, rows, history: h, examples: 5});
  assert.deepEqual(r.onlyArchive.reasons, {'missing-day': 1});
  // Replayed: X1693/24 issued on the day read at the front, A2896/24 issued
  // before 2024-05-20 (not read); E2015/24 issued after both.
  const ids = (why) => (r.onlyReplay.examples[why] || []).map((e) => e.id).sort();
  assert.deepEqual(ids('missing-day'), ['A2896/24', 'X1693/24']);
  assert.deepEqual(r.onlyReplay.examples['missing-day'].find((e) => e.id === 'X1693/24').also, ['qkkkk']);
  assert.deepEqual(ids('not-started'), ['E2015/24']);
  // replayRange and replayFacts take the same first day, end and partial days.
  const range = replayRange(state, '2026-12-04T01:13:00Z');
  assert.deepEqual([h.first, h.afterRead], [range.from, range.afterRead]);
  assert.equal(new Date(h.partialUntil).toISOString(), replayFacts(state, at).partialUntil);
});

test('published under another id than the rows: the parts\' time first, multipart also when they are off the list', () => {
  const {state} = history({skip: []});
  const h = historyFacts(state);
  const published = (at) => replayAt(buildIndex(rows), at).items.filter((i) => i.id === 'B0381/24');
  for (const [rules, at, want] of [
    [{multipart: 'separate', estAfterEnd: 'end'}, T('2024-05-28T12:00:00Z'), ['est-ended', 'multipart', 'qkkkk']],
    [{multipart: 'separate'}, T('2024-05-28T12:00:00Z'), ['multipart', 'qkkkk']],
    [{multipart: 'separate'}, T('2024-01-10T00:00:00Z'), ['issued-later', 'multipart', 'qkkkk']],
  ]) {
    const index = buildIndex(rows, rules), times = new Map([['RPHI', at]]);
    const archive = at < T('2024-02-01T00:00:00Z') ? [{...published(T('2024-05-28T12:00:00Z'))[0]}] : published(at);
    assert.equal(archive.length, 1);
    const r = compareItems({archive, replay: [], times, index, rows, history: h, rules});
    const [why] = Object.keys(r.onlyArchive.reasons);
    assert.deepEqual([why, ...r.onlyArchive.examples[why][0].also], want, JSON.stringify(rules));
  }
  // The other way round: the rules merge the parts (B0381/24, past its EST
  // with estAfterEnd=end), the published list has them part by part.
  const rules = {estAfterEnd: 'end'}, index = buildIndex(rows, rules), at = T('2024-05-28T12:00:00Z');
  const part = {...published(at)[0], id: 'B0381/24A02', text: noticeText(row('12480190').FULL_TEXT).text};
  const r = compareItems({archive: [part], replay: [], times: new Map([['RPHI', at]]), index, rows, history: h, rules});
  assert.deepEqual(r.onlyArchive.reasons, {'est-ended': 1});
  assert.deepEqual(r.onlyArchive.examples['est-ended'][0].also, ['multipart', 'qkkkk']);
});

test('a number given again to another notice: the old notice\'s entries and rows are not this one\'s', () => {
  const {state} = history();
  const h = historyFacts(state), index = buildIndex(rows);
  const at = T('2024-06-01T03:00:00Z'), times = new Map([['RJJJ', at], ['RKRR', at], ['RPHI', at]]);
  // P0258/24 at RJJJ is a NOTAMC of 2024-01-14 in the rows (ended by
  // 2024-01-17); E2171/24 at RKRR is issued 2024-06-05; B0381/24 at RPHI
  // 2024-02-01. The published notices below take the same numbers months away.
  const notice = (id, location, issued) => made(id, location, `${id} NOTAMN\r\nQ)${location}/QWELW/IV/BO/W/000/050/3500N13500E005\r\nA)${location} B)2405210300 C)2406210300\r\nE)ANOTHER NOTICE`, T(issued));
  const archive = [
    notice('P0258/24', 'RJJJ', '2024-05-21T03:00:00Z'), // read: not in the rows
    notice('P0258/23', 'RJJJ', '2024-05-20T03:00:00Z'), // a number the rows lack: no number-reused
    notice('E2171/24', 'RKRR', '2023-12-20T03:00:00Z'), // before the rows' E2171/24: not issued-later
    notice('B0381/24A02', 'RPHI', '2024-05-21T03:00:00Z'), // the rows' B0381/24 is another notice: not multipart, not est-...
  ];
  const r = compareItems({archive, replay: [], times, index, rows, history: h, examples: 5});
  const got = Object.fromEntries(Object.entries(r.onlyArchive.examples).flatMap(([why, list]) => list.map((e) => [`${e.location}|${e.id}`, [why, ...e.also]])));
  assert.deepEqual(got, {
    'RJJJ|P0258/24': ['not-in-rows', 'number-reused'],
    'RJJJ|P0258/23': ['missing-day'],
    'RKRR|E2171/24': ['not-in-rows', 'number-reused'],
    'RPHI|B0381/24A02': ['not-in-rows', 'number-reused'],
  });
  // On a day not read, the missing day is the main reason.
  const missing = compareItems({archive: [notice('P0258/24', 'RJJJ', '2024-05-20T03:00:00Z')], replay: [], times, index, rows, history: h});
  assert.deepEqual([...Object.keys(missing.onlyArchive.reasons), ...missing.onlyArchive.examples['missing-day'][0].also], ['missing-day', 'number-reused']);
  // Within PART_WINDOW_MS it is the same notice (the NOTAMC, ended).
  const same = compareItems({archive: [notice('P0258/24', 'RJJJ', '2024-01-14T06:43:00Z')], replay: [], times, index, rows, history: h});
  assert.deepEqual(same.onlyArchive.reasons, {'notamc-ended': 1});
  // The replay side: the published B0381/24A02 of months later is another
  // notice, so the replayed B0381/24 is not multipart.
  const b0381 = replayAt(index, at).items.filter((i) => i.id === 'B0381/24');
  const rr = compareItems({archive: [notice('B0381/24A02', 'RPHI', '2024-05-21T03:00:00Z')], replay: b0381, times, index, rows, history: h});
  assert.deepEqual(rr.onlyReplay.examples['est-past'][0].also, ['missing-day', 'qkkkk']);
  const near = compareItems({archive: [{...b0381[0], id: 'B0381/24A02', text: noticeText(row('12480190').FULL_TEXT).text}], replay: b0381, times, index, rows, history: h});
  assert.deepEqual(near.onlyReplay.examples['est-past'][0].also, ['missing-day', 'multipart', 'qkkkk']);
});

test('the series over several points: each notice once, with the main reason of the oldest point', () => {
  const point = (buildAt, why) => {
    const onlyArchive = {};
    Object.defineProperty(onlyArchive, 'keys', {value: [{key: 'UHHH|Y0310/26', location: 'UHHH', id: 'Y0310/26', why}], enumerable: false});
    return {buildAt, variants: [{onlyArchive}]};
  };
  assert.deepEqual(seriesOver([point('2026-12-03T15:17:00Z', 'ended'), point('2026-12-02T11:14:00Z', 'not-in-rows')]), {UHHH: {Y: {'not-in-rows': 1}}});
});

test('archive only: on the list in the rows yet not replayed is unexplained (a fault); a row kept but named before it came is late-target', () => {
  const {state} = history({skip: []});
  const h = historyFacts(state), index = buildIndex(rows);
  const at = T('2024-05-28T12:00:00Z'), times = new Map(batchCodes.map((c) => [c, at]));
  const replay = replayAt(index, at).items;
  const r = compareItems({archive: replay, replay: replay.filter((i) => i.id !== 'A2896/24'), times, index, rows, history: h});
  assert.deepEqual(r.onlyArchive.reasons, {unexplained: 1});
  assert.equal(r.onlyArchive.examples.unexplained[0].id, 'A2896/24');
  // Y9656/25 at UHMM came 11 minutes after Y9997/25 cancelled it (LATE_TARGET_MS).
  const late = T('2025-06-24T18:00:00Z');
  const l = compareItems({archive: [made('Y9656/25', 'UHMM', 'Y9656/25 NOTAMN\r\nE)LATE', T('2025-06-24T16:41:00Z'))], replay: [], times: new Map([['UHMM', late]]), index, rows, history: h});
  assert.deepEqual(l.onlyArchive.reasons, {'row-skipped:late-target': 1});
});

test('archive only: filed under another location counts only for rows issued by P', () => {
  const {state} = history({skip: []});
  const h = historyFacts(state), index = buildIndex(rows), withRow = [...rows, filedElsewhere];
  const zbpe = {...replayAt(index, T('2024-05-28T12:00:00Z')).items.find((i) => i.id === 'A4069/23'), location: 'ZBPE'};
  const at = (t) => compareItems({archive: [zbpe], replay: [], times: new Map([['ZBPE', T(t)]]), index, rows: withRow, history: h}).onlyArchive.reasons;
  assert.deepEqual(at('2024-05-28T12:00:00Z'), {'other-location': 1});
  assert.deepEqual(at('2023-12-21T00:00:00Z'), {'not-in-rows': 1}, 'the row filed elsewhere was issued 2023-12-22');
});

test('replay only: letterless (letterless=keep) and filed under another location the published list has', () => {
  const {state} = history({skip: []});
  const h = historyFacts(state), rules = {letterless: 'keep'}, index = buildIndex(rows, rules);
  const at = T('2024-01-10T00:00:00Z'), times = new Map(batchCodes.map((c) => [c, at]));
  const replay = replayAt(index, at).items;
  const r = compareItems({archive: replay.filter((i) => i.id !== '0573/23'), replay, times, index, rows, history: h, rules});
  assert.deepEqual(r.onlyReplay.reasons, {letterless: 1});
  assert.equal(r.onlyReplay.examples.letterless[0].id, '0573/23');
  // A4069/23 at ZSHA whose A) names ZBPE too; the published list has it at ZBPE only.
  const base = buildIndex(rows), a4069 = replayAt(base, T('2024-05-28T12:00:00Z')).items.find((i) => i.id === 'A4069/23');
  const both = {...a4069, text: a4069.text.replace(/A\)\s*ZSHA/, 'A)ZSHA ZBPE')};
  const o = compareItems({archive: [{...a4069, location: 'ZBPE', text: 'A4069/23 NOTAMR A1367/23\r\nE)ELSEWHERE'}], replay: [both],
    times: new Map([['ZSHA', T('2024-05-28T12:00:00Z')], ['ZBPE', T('2024-05-28T12:00:00Z')]]), index: base, rows, history: h});
  assert.deepEqual(o.onlyReplay.reasons, {'other-location': 1});
});

test('a text that differs in white space only is counted apart, not in the distance', () => {
  const {state} = history({skip: []});
  const h = historyFacts(state), index = buildIndex(rows);
  const at = T('2024-05-28T12:00:00Z'), times = new Map(batchCodes.map((c) => [c, at]));
  const replay = replayAt(index, at).items;
  const archive = clone(replay).map((i) => (i.id === 'A2896/24' ? {...i, text: i.text.replaceAll('\r\n', '\n')} : i));
  const r = compareItems({archive, replay, times, index, rows, history: h});
  assert.deepEqual([r.differ.count, r.differ.whitespaceOnly, r.differ.fields, r.distance], [0, 1, {'text-whitespace': 1}, 0]);
});

test('the series of a number; --at showing the same point twice compares it once', () => {
  assert.deepEqual(['M0012/24', 'L0003/24A02', '3354/23', 'SWUU 1713', 'V0101/25'].map(seriesOf), ['M', 'L', '-', '?', 'V']);
  const {state} = history();
  const archive = archiveDir();
  const pts = archivePoints(archive, historyFacts(state), [T('2024-08-06T00:00:00Z'), T('2024-06-01T06:00:00Z'), T('2024-08-05T23:00:00Z')]);
  assert.deepEqual(pts.map((p) => p.buildAt), ['2024-06-01T05:14:34.000Z', '2024-08-05T13:14:34.000Z']);
});
