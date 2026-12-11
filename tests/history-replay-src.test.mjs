// Past NOTAM rows (history branch) to the collector's notices and the set in
// force at a time (history/replay-src.mjs). The fixture is 31 rows copied
// unchanged from the history branch (v1/aviation/2023/12/18 .. 2024/07/01):
// NOTAMN, NOTAMR and NOTAMC chains, PERM, EST, UFN, a number without a series
// letter and its lettered twin, two multipart NOTAMs (one replacing the
// other), a NOTAM split over three messages, a relayed copy with a service
// line, and `Q) ` with a space.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  RULES, REPLAY_SOURCE, PART_WINDOW_MS, stamp, noticeText, rowFacts, buildIndex, activeAt, noticeOf, recordsAt, replayAt, srcHash,
} from '../history/replay-src.mjs';
import {featureToNotice} from '../site/lib/nms-provider.ts';
import {batchCodes} from '../site/lib/locations.ts';

const rows = readFileSync(new URL('./fixtures/history-replay/rows.ndjson', import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const T = (s) => Date.parse(s);
const ids = (index, at, location) => activeAt(index, at).filter((e) => !location || e.location === location).map((e) => e.id).sort();
const row = (seq) => rows.find((r) => r.SEQ === seq);

test('the AFTN message becomes the text the FAA list holds', () => {
  const {text, closed} = noticeText(row('12933713').FULL_TEXT);
  assert.ok(closed);
  assert.match(text, /^U1678\/24 NOTAMN\r\nQ\)RJJJ\/QWULW/);
  assert.ok(!text.includes('RJAAYNYX') && !text.endsWith(')') && !/\s$/.test(text));
  // A relayed copy: its service line after the message is not part of it.
  const relayed = noticeText(row('12787846').FULL_TEXT);
  assert.ok(!relayed.text.includes('QSP'));
  assert.equal(relayed.text, noticeText(row('12787652').FULL_TEXT).text);
  assert.equal(noticeText('no message here'), null);
  assert.equal(stamp('2402300000'), null, 'February 30 is not a time');
  assert.equal(stamp('2406010116'), T('2024-06-01T01:16:00Z'));
});

test('rows: kinds, ends, parts, and numbers without a letter', () => {
  const f = (seq, rules) => rowFacts(row(seq), rules);
  assert.deepEqual([f('12953219').kind, f('12953219').ref, f('12953219').endKind], ['R', 'E2015/24', 'time']);
  assert.deepEqual([f('12939050').kind, f('12939050').endKind, f('12939050').start], ['C', 'notamc', T('2024-06-01T01:16:00Z')]);
  assert.equal(f('12323102').endKind, 'perm');
  assert.deepEqual([f('12817900').endKind, f('12817900').end], ['est', T('2024-05-31T23:59:00Z')]);
  assert.deepEqual([f('12323287').endKind, f('12323287').end], ['est', T('2024-06-30T15:59:00Z')], '"C)… EST" with a space');
  assert.equal(f('12400274').endKind, 'ufn');
  assert.deepEqual([f('12307328').number, f('12307328').part, f('12307328').partCount], ['P2436/23', 'A', 2]);
  assert.equal(f('12940701').location, 'RPHI', '`Q) ` with a space');
  assert.deepEqual(f('12323101'), {skip: 'letterless'});
  assert.equal(f('12323101', {...RULES, letterless: 'keep'}).number, '0573/23');
  assert.deepEqual(rowFacts({...row('12933713'), FULL_TEXT: 'GG X\r\n010000 Y\r\nno message'}), {skip: 'no-notam-text'});
  assert.deepEqual(rowFacts({...row('12933713'), ISSUE_TIME: '24060'}), {skip: 'issue-time'});
});

test('each notice is the one the FAA path makes from the same text', () => {
  const index = buildIndex(rows);
  const entry = (id) => index.entries.find((e) => e.id === id);
  for (const e of index.entries) {
    const n = noticeOf(e);
    assert.equal(n.text, e.text);
    assert.equal(n.location, e.location);
    assert.equal(n.issued, e.issued);
  }
  // NOTAMN: the same as featureToNotice with the FAA's own fields.
  const u = entry('U1678/24');
  const direct = featureToNotice({properties: {coreNOTAMData: {
    notam: {icaoLocation: 'RJJJ', issued: '2024-05-31T00:51:00.000Z', effectiveStart: '2024-06-01T00:00:00.000Z', effectiveEnd: '2024-06-01T06:00:00.000Z'},
    notamTranslation: [{type: 'ICAO', formattedText: u.text}]}}, geometry: null});
  assert.deepEqual(noticeOf(u), direct);
  assert.ok(direct.shapes.length && direct.purpose === 'drone');
  // NOTAMC: listed from its issue to 72 hours after, shown as cancelled.
  const c = noticeOf(entry('U1690/24'));
  assert.deepEqual([c.start, c.end, c.cancelled], [T('2024-06-01T01:16:00Z'), T('2024-06-04T01:16:00Z'), true]);
  assert.deepEqual([noticeOf(entry('L5452/23')).permanent, noticeOf(entry('L5452/23')).end], [true, null]);
  assert.deepEqual([noticeOf(entry('P0256/24')).permanent, noticeOf(entry('P0256/24')).end], [false, null], 'UFN');
  assert.equal(noticeOf(entry('X1693/24')).end, T('2024-05-31T23:59:00Z'), 'EST: the estimated end, as the FAA gives it');
  // A part's number is kept: parseNotice alone would read B4668/23 from the header.
  assert.equal(noticeOf(entry('B0001/24')).id, 'B0001/24');
});

test('in force at P: issue, end, NOTAMR and NOTAMC', () => {
  const index = buildIndex(rows);
  // Listed from the issue, before B).
  assert.deepEqual(ids(index, T('2024-05-31T00:50:00Z'), 'RJJJ').includes('U1678/24'), false);
  assert.ok(ids(index, T('2024-05-31T00:51:00Z'), 'RJJJ').includes('U1678/24'));
  // NOTAMC: the target goes at the cancel's issue; the cancel stays 72 h.
  assert.ok(ids(index, T('2024-06-01T01:15:00Z'), 'RJJJ').includes('U1678/24'));
  const atCancel = ids(index, T('2024-06-01T01:16:00Z'), 'RJJJ');
  assert.ok(!atCancel.includes('U1678/24') && atCancel.includes('U1690/24'));
  assert.ok(ids(index, T('2024-06-04T01:15:00Z'), 'RJJJ').includes('U1690/24'));
  assert.ok(!ids(index, T('2024-06-04T01:16:00Z'), 'RJJJ').includes('U1690/24'));
  // NOTAMR: E2171/24 replaces E2015/24; E2180/24 cancels E2171/24.
  assert.deepEqual(ids(index, T('2024-06-05T02:09:00Z'), 'RKRR'), ['E2015/24']);
  assert.deepEqual(ids(index, T('2024-06-05T02:10:00Z'), 'RKRR'), ['E2171/24']);
  assert.deepEqual(ids(index, T('2024-06-05T07:32:00Z'), 'RKRR'), ['E2180/24']);
  // A fixed end takes it off (Z0491/24 ends 09:00 after Z0493/24 replaced it; Z0493/24 ends 11:00).
  assert.ok(ids(index, T('2024-04-23T10:59:00Z'), 'RJJJ').includes('Z0493/24'));
  assert.ok(!ids(index, T('2024-04-23T11:00:00Z'), 'RJJJ').includes('Z0493/24'));
  // PERM until cancelled; UFN until cancelled.
  assert.ok(ids(index, T('2024-02-08T15:08:00Z'), 'RJNK').includes('L5452/23'));
  assert.deepEqual(ids(index, T('2024-02-08T15:09:00Z'), 'RJNK'), ['L1229/24']);
  assert.ok(ids(index, T('2024-01-14T06:42:00Z'), 'RJJJ').includes('P0256/24'));
  assert.deepEqual(ids(index, T('2024-01-14T06:43:00Z'), 'RJJJ').filter((id) => id.startsWith('P02')), ['P0258/24']);
});

test('EST: kept past its estimated end until replaced (RULES.estAfterEnd)', () => {
  const at = T('2024-06-01T00:10:00Z'); // X1693/24 EST 2024-05-31 23:59; X2265/24 replaces it at 00:22
  assert.ok(ids(buildIndex(rows), at, 'RJJJ').includes('X1693/24'));
  assert.ok(!ids(buildIndex(rows, {...RULES, estAfterEnd: 'end'}), at, 'RJJJ').includes('X1693/24'));
  assert.deepEqual(ids(buildIndex(rows), T('2024-06-01T00:22:00Z'), 'RJJJ').filter((id) => id.startsWith('X')), ['X2265/24']);
});

test('numbers without a letter: left out, or kept with their own NOTAMC (RULES.letterless)', () => {
  assert.deepEqual(ids(buildIndex(rows), T('2024-01-01T00:00:00Z'), 'RJNK'), ['L5452/23']);
  const kept = buildIndex(rows, {...RULES, letterless: 'keep'});
  assert.deepEqual(ids(kept, T('2024-01-01T00:00:00Z'), 'RJNK'), ['0573/23', 'L5452/23']);
  assert.deepEqual(ids(kept, T('2024-02-08T15:09:00Z'), 'RJNK'), ['0084/24', 'L1229/24']);
  assert.equal(noticeOf(kept.entries.find((e) => e.id === '0573/23')).id, '0573/23');
});

test('multipart NOTAMs and split messages are one notice (RULES.multipart)', () => {
  const index = buildIndex(rows);
  const p = index.entries.filter((e) => e.number === 'P2436/23');
  assert.equal(p.length, 1);
  assert.equal(p[0].id, 'P2436/23');
  assert.deepEqual(p[0].seqs, ['12307328', '12307329']);
  assert.ok(p[0].text.startsWith('P2436/23A02 NOTAMN'));
  assert.ok(p[0].text.includes('425720N1315425E-430200N1315600E'), 'part B is in the text');
  assert.equal((p[0].text.match(/NOTAMN/g) || []).length, 1, 'only the first header');
  const partA = noticeOf({...p[0], text: rowFacts(row('12307328')).text});
  assert.ok(noticeOf(p[0]).shapes.length > partA.shapes.length, 'the areas in part B are drawn');
  // B0381/24 (two parts) replaces B0001/24 (two parts).
  assert.ok(ids(index, T('2024-02-01T01:20:00Z'), 'RPHI').includes('B0001/24'));
  assert.deepEqual(ids(index, T('2024-02-01T01:21:00Z'), 'RPHI').filter((id) => id.startsWith('B0')), ['B0381/24']);
  // Kept apart: each part is a notice; a reference to the number takes both.
  const apart = buildIndex(rows, {...RULES, multipart: 'separate'});
  assert.deepEqual(apart.entries.filter((e) => e.number === 'P2436/23').map((e) => e.id), ['P2436/23A02', 'P2436/23B02']);
  assert.deepEqual(ids(apart, T('2024-02-01T01:21:00Z'), 'RPHI').filter((id) => id.startsWith('B0')), ['B0381/24A02', 'B0381/24B02']);
  // Three messages of A4069/23 (same header and minute) are one text, in order.
  const a = index.entries.find((e) => e.id === 'A4069/23');
  assert.deepEqual(a.seqs, ['12323287', '12323288', '12323290']);
  assert.ok(a.text.indexOf("'VMB'-V11") > 0 && a.text.indexOf("'VMB'-V11") < a.text.indexOf("NDB'ZJ'-G345"));
  assert.ok(ids(index, T('2024-06-18T03:14:00Z'), 'ZSHA').includes('A4069/23'));
  assert.deepEqual(ids(index, T('2024-06-18T03:15:00Z'), 'ZSHA'), ['A1590/24']);
  assert.ok(PART_WINDOW_MS >= 3 * 3600000);
});

test('a relayed copy is not a second notice', () => {
  const index = buildIndex(rows);
  const z = index.entries.filter((e) => e.id === 'Z0493/24');
  assert.equal(z.length, 1);
  assert.equal(z[0].seq, '12787652');
  assert.equal(index.stats.resent, 1);
});

test('the payload is codePayload of the 80 locations, fetched at P', () => {
  const index = buildIndex(rows);
  const at = T('2024-06-01T00:30:00Z');
  const p = replayAt(index, at);
  assert.deepEqual(Object.keys(p), ['items', 'searched', 'statuses', 'errors', 'fetchedAt', 'newestFetchedAt', 'incomplete', 'stale', 'refreshMinutes', 'environment', 'source']);
  assert.deepEqual(p.searched, batchCodes);
  assert.equal(p.searched.length, 80);
  assert.equal(p.source, REPLAY_SOURCE);
  assert.deepEqual([p.fetchedAt, p.newestFetchedAt, p.stale, p.incomplete, p.errors], [at, at, false, false, []]);
  assert.ok(p.statuses.every((s) => s.state === 'ok'));
  assert.equal(p.items.length, activeAt(index, at).length);
  assert.equal(p.statuses.find((s) => s.code === 'RJJJ').count, p.items.filter((i) => i.location === 'RJJJ').length);
  assert.deepEqual(p.items.map((i) => i.id).sort(), ids(index, at));
  // A location outside the list is left out of the records.
  assert.deepEqual(recordsAt(index, at, ['RJJJ']).map((r) => r.code), ['RJJJ']);
  assert.throws(() => replayAt(index, NaN));
});

test('the same rows give the same payload, whatever the clock and the row order', () => {
  const points = ['2024-01-01T00:00:00Z', '2024-02-01T01:21:00Z', '2024-06-01T00:10:00Z', '2024-06-05T03:00:00Z', '2024-07-02T00:00:00Z'].map(T);
  const run = (input) => { const index = buildIndex(input); return points.map((at) => srcHash(replayAt(index, at))); };
  const first = run(rows);
  const realNow = Date.now;
  try {
    for (const now of [T('2024-07-03T00:00:00Z'), T('2031-01-01T00:00:00Z')]) {
      Date.now = () => now;
      assert.deepEqual(run(rows), first, `clock at ${new Date(now).toISOString()}`);
    }
  } finally { Date.now = realNow; }
  const shuffled = [...rows].reverse();
  [shuffled[3], shuffled[17]] = [shuffled[17], shuffled[3]];
  assert.deepEqual(run(shuffled), first, 'row order');
  // Asking twice from one index changes nothing it keeps.
  const index = buildIndex(rows);
  const once = replayAt(index, points[3]);
  assert.equal(srcHash(replayAt(index, points[3])), srcHash(once));
  assert.equal(new Set(first).size, first.length, 'the points differ');
});
