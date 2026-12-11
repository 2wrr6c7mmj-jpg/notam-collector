// Past NOTAM rows (history branch) to the collector's notices and the set in
// force at a time (history/replay-src.mjs). The fixture is 43 rows copied
// unchanged from the history branch (v1/aviation/2023/12/18 .. 2025/06/24):
// NOTAMN, NOTAMR and NOTAMC chains, PERM, EST, UFN, a number without a series
// letter and its lettered twin, multipart NOTAMs (one replacing another, one
// whose part B came twice), NOTAMs sent as messages marked END PART (three
// and two, not in SEQ order), copies marked DUPE, a copy cut short in the same
// minute, a relayed copy with a service line, a NOTAMC listed before the
// NOTAMN it cancels, and `Q) ` with a space.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {
  RULES, REPLAY_SOURCE, PART_WINDOW_MS, LATE_TARGET_MS, stamp, noticeText, rowFacts, checkRules, parseRule, buildIndex, activeAt,
  namedPairs, noticeOf, recordsAt, replayAt, srcHash, readHistoryRows, conversionReport,
} from '../history/replay-src.mjs';
import {packDay} from '../history/xnotam.mjs';
import {featureToNotice} from '../site/lib/nms-provider.ts';
import {batchCodes} from '../site/lib/locations.ts';

const rows = readFileSync(new URL('./fixtures/history-replay/rows.ndjson', import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const T = (s) => Date.parse(s);
const ids = (index, at, location) => activeAt(index, at).filter((e) => !location || e.location === location).map((e) => e.id).sort();
const row = (seq) => rows.find((r) => r.SEQ === seq);
const HOUR = 3600000;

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
  // The sender's marks after the message come off: END PART and DUPE.
  const part3 = noticeText(row('12323288').FULL_TEXT);
  assert.deepEqual([part3.closed, part3.piece, part3.dupe], [true, {n: 3, of: 3}, false]);
  assert.ok(!/END PART|\)$/.test(part3.text) && part3.text.endsWith('A POINT BEYOND ALDAP.'));
  const dupe = noticeText(row('12500149').FULL_TEXT);
  assert.deepEqual([dupe.closed, dupe.piece, dupe.dupe], [true, null, true]);
  assert.equal(dupe.text, noticeText(row('12500074').FULL_TEXT).text);
  // A message cut short: no closing parenthesis.
  assert.equal(noticeText(row('12866383').FULL_TEXT).closed, false);
  assert.equal(stamp('2402300000'), null, 'February 30 is not a time');
  assert.equal(stamp('2406010116'), T('2024-06-01T01:16:00Z'));
});

test('rows: kinds, ends, parts, and numbers without a letter', () => {
  const f = (seq, rules) => rowFacts(row(seq), rules);
  assert.deepEqual([f('12953219').kind, f('12953219').ref, f('12953219').endKind], ['R', 'E2015/24', 'time']);
  // NOTAMC: starts at its B) (01:14, issued 01:16), ends 72 hours after.
  assert.deepEqual([f('12939050').kind, f('12939050').endKind, f('12939050').issued, f('12939050').start, f('12939050').end],
    ['C', 'notamc', T('2024-06-01T01:16:00Z'), T('2024-06-01T01:14:00Z'), T('2024-06-04T01:14:00Z')]);
  // Without a B), at its issue time.
  const noB = {...row('12939050'), FULL_TEXT: row('12939050').FULL_TEXT.replace(/ B\)\d{10}/, '')};
  assert.deepEqual([rowFacts(noB).start, rowFacts(noB).end], [T('2024-06-01T01:16:00Z'), T('2024-06-04T01:16:00Z')]);
  assert.equal(f('12939050', {notamcListMs: 24 * HOUR}).end, T('2024-06-02T01:14:00Z'));
  assert.equal(f('12323102').endKind, 'perm');
  assert.deepEqual([f('12817900').endKind, f('12817900').end], ['est', T('2024-05-31T23:59:00Z')]);
  assert.deepEqual([f('12323287').endKind, f('12323287').end], ['est', T('2024-06-30T15:59:00Z')], '"C)… EST" with a space');
  assert.equal(f('12400274').endKind, 'ufn');
  assert.deepEqual([f('12307328').number, f('12307328').part, f('12307328').partCount], ['P2436/23', 'A', 2]);
  assert.equal(f('12940701').location, 'RPHI', '`Q) ` with a space');
  assert.deepEqual(f('12323101'), {skip: 'letterless'});
  assert.equal(f('12323101', {letterless: 'keep'}).number, '0573/23');
  assert.deepEqual([f('12323288').piece, f('12323288').pieceCount, f('12500149').dupe], [3, 3, true]);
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
  // NOTAMC: from its B) to 72 hours after, shown as cancelled.
  const c = noticeOf(entry('U1690/24'));
  assert.deepEqual([c.issued, c.start, c.end, c.cancelled], [T('2024-06-01T01:16:00Z'), T('2024-06-01T01:14:00Z'), T('2024-06-04T01:14:00Z'), true]);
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
  // NOTAMC: the target goes at the cancel's issue (01:16, after its B) 01:14);
  // the cancel is listed from its issue until 72 h after its B).
  assert.ok(ids(index, T('2024-06-01T01:15:00Z'), 'RJJJ').includes('U1678/24'));
  assert.ok(!ids(index, T('2024-06-01T01:15:00Z'), 'RJJJ').includes('U1690/24'));
  const atCancel = ids(index, T('2024-06-01T01:16:00Z'), 'RJJJ');
  assert.ok(!atCancel.includes('U1678/24') && atCancel.includes('U1690/24'));
  assert.ok(ids(index, T('2024-06-04T01:13:00Z'), 'RJJJ').includes('U1690/24'));
  assert.ok(!ids(index, T('2024-06-04T01:14:00Z'), 'RJJJ').includes('U1690/24'));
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
  assert.ok(!ids(buildIndex(rows, {estAfterEnd: 'end'}), at, 'RJJJ').includes('X1693/24'));
  assert.deepEqual(ids(buildIndex(rows), T('2024-06-01T00:22:00Z'), 'RJJJ').filter((id) => id.startsWith('X')), ['X2265/24']);
});

test('numbers without a letter: left out, or kept with their own NOTAMC (RULES.letterless)', () => {
  assert.deepEqual(ids(buildIndex(rows), T('2024-01-01T00:00:00Z'), 'RJNK'), ['L5452/23']);
  const kept = buildIndex(rows, {letterless: 'keep'});
  assert.deepEqual(ids(kept, T('2024-01-01T00:00:00Z'), 'RJNK'), ['0573/23', 'L5452/23']);
  assert.deepEqual(ids(kept, T('2024-02-08T15:09:00Z'), 'RJNK'), ['0084/24', 'L1229/24']);
  assert.equal(noticeOf(kept.entries.find((e) => e.id === '0573/23')).id, '0573/23');
});

test('multipart NOTAMs are one notice (RULES.multipart)', () => {
  const index = buildIndex(rows);
  const p = index.entries.filter((e) => e.number === 'P2436/23');
  assert.equal(p.length, 1);
  assert.equal(p[0].id, 'P2436/23');
  assert.deepEqual(p[0].seqs, ['12307328', '12307329']);
  assert.ok(p[0].text.startsWith('P2436/23A02 NOTAMN'));
  assert.ok(p[0].text.includes('425720N1315425E-430200N1315600E'), 'part B is in the text');
  assert.equal((p[0].text.match(/NOTAMN/g) || []).length, 1, 'only the first header');
  // Part A's own F)/G) are not left in the middle; part B's close the text.
  assert.equal((p[0].text.match(/F\)20M AMSL {2}G\)2300M AMSL/g) || []).length, 1);
  assert.ok(p[0].text.endsWith('20M AMSL-2300M AMSL.\r\nF)20M AMSL  G)2300M AMSL'));
  assert.ok(p[0].text.includes('6. WI 5KM EITHER SIDE OF LINE JOINING POINTS:\r\n   430000N1314000E'));
  const partA = noticeOf({...p[0], text: rowFacts(row('12307328')).text});
  assert.ok(noticeOf(p[0]).shapes.length > partA.shapes.length, 'the areas in part B are drawn');
  // B0381/24 (two parts) replaces B0001/24 (two parts).
  assert.ok(ids(index, T('2024-02-01T01:20:00Z'), 'RPHI').includes('B0001/24'));
  assert.deepEqual(ids(index, T('2024-02-01T01:21:00Z'), 'RPHI').filter((id) => id.startsWith('B0')), ['B0381/24']);
  // Part B sent again 4 minutes later, its E) filled: the newer part B only.
  const y = index.entries.find((e) => e.id === 'Y4452/24');
  assert.deepEqual(y.seqs, ['13664406', '13664418']);
  assert.ok(y.text.includes('450328N1333659E') && !/\r\nE\)\r\n/.test(y.text));
  // Kept apart: each part is a notice; a reference to the number takes both.
  const apart = buildIndex(rows, {multipart: 'separate'});
  assert.deepEqual(apart.entries.filter((e) => e.number === 'P2436/23').map((e) => e.id), ['P2436/23A02', 'P2436/23B02']);
  assert.deepEqual(ids(apart, T('2024-02-01T01:21:00Z'), 'RPHI').filter((id) => id.startsWith('B0')), ['B0381/24A02', 'B0381/24B02']);
  assert.equal(apart.entries.find((e) => e.id === 'P2436/23A02').text, rowFacts(row('12307328')).text, 'a part alone keeps its F)/G)');
  assert.ok(PART_WINDOW_MS >= 3 * HOUR);
});

test('messages marked END PART are one text in the order of their marks', () => {
  for (const rules of [RULES, {multipart: 'separate'}]) {
    const index = buildIndex(rows, rules);
    // A4069/23: SEQ order is parts 1, 3, 2.
    const a = index.entries.find((e) => e.id === 'A4069/23');
    assert.deepEqual(a.seqs, ['12323287', '12323290', '12323288']);
    const at = (s) => a.text.indexOf(s);
    assert.ok(at('BENNIU\r\n') > 0 && at('BENNIU\r\n') < at("NDB'ZJ'-G345") && at("NDB'ZJ'-G345") < at("'VMB'-V11-DOGVI"));
    assert.ok(a.text.endsWith('ALDAP AND A POINT BEYOND ALDAP.'));
    assert.ok(!/END PART/.test(a.text));
    assert.equal((a.text.match(/NOTAMR/g) || []).length, 1, 'only the first header');
    // A4108/23: part 2 came first.
    const z = index.entries.find((e) => e.id === 'A4108/23');
    assert.deepEqual(z.seqs, ['12343421', '12343420']);
    assert.ok(z.text.endsWith('WHOLE INFORMATION.') && !/END PART/.test(z.text));
  }
  const index = buildIndex(rows);
  assert.ok(ids(index, T('2024-06-18T03:14:00Z'), 'ZSHA').includes('A4069/23'));
  assert.deepEqual(ids(index, T('2024-06-18T03:15:00Z'), 'ZSHA'), ['A1590/24']);
});

test('a copy sent again in the same minute is not joined: DUPE, or cut short', () => {
  const index = buildIndex(rows);
  // A0323/24: the copy marked DUPE has the same text; one notice, the text once.
  const a = index.entries.filter((e) => e.id === 'A0323/24');
  assert.equal(a.length, 1);
  assert.equal(a[0].seqs.length, 1);
  assert.equal(a[0].text, noticeText(row('12500074').FULL_TEXT).text);
  // A2896/24: a copy cut short in the same minute; the whole one is kept.
  const u = index.entries.filter((e) => e.id === 'A2896/24');
  assert.deepEqual(u.map((e) => e.seqs), [['12863848'], ['12875046']]);
  assert.equal(u[0].text, noticeText(row('12863848').FULL_TEXT).text);
  assert.ok(u.every((e) => e.closed));
  // Two days later another copy (DUPE, other text) replaces it, without its mark.
  assert.deepEqual(ids(index, T('2024-05-16T10:50:00Z'), 'UHWW'), ['A2896/24']);
  assert.equal(activeAt(index, T('2024-05-16T10:50:00Z')).find((e) => e.location === 'UHWW').seq, '12875046');
  assert.ok(!/DUPE/.test(u[1].text));
  assert.deepEqual(index.stats.dropped, {dupe: 1, same: 0, cut: 1, older: 1});
});

test('a notice listed after the NOTAMC that names it is not listed', () => {
  const index = buildIndex(rows);
  // Y9997/25 (16:30) cancels Y9656/25, whose row is issued 16:41.
  assert.equal(index.entries.some((e) => e.id === 'Y9656/25'), false);
  assert.equal(index.stats.lateTarget, 1);
  for (const at of ['2025-06-24T16:41:00Z', '2025-06-25T00:00:00Z'].map(T)) assert.deepEqual(ids(index, at, 'UHMM'), ['Y9997/25']);
  assert.ok(LATE_TARGET_MS >= HOUR);
  // A set holding a NOTAMC with its target is refused before codePayload.
  const target = {...index.entries.find((e) => e.id === 'U1678/24'), removedAt: Infinity};
  const cancel = index.entries.find((e) => e.id === 'U1690/24');
  assert.equal(namedPairs([target, cancel]).length, 1);
  const broken = {...index, entries: index.entries.map((e) => (e.id === 'U1678/24' ? target : e))};
  assert.throws(() => replayAt(broken, T('2024-06-01T02:00:00Z')), /listed with the notice they name/);
  assert.equal(namedPairs(activeAt(index, T('2024-06-01T02:00:00Z'))).length, 0);
});

test('a late NOTAMC that is itself kept off the list still cancels what it names', () => {
  const cancel = row('14497774'), late = row('14497793');
  // Y1000/25 (PERM, 00:00); Y9997/25 cancels Y9656/25 at 16:30; the row for
  // Y9656/25 comes at 16:41 as a NOTAMC of Y1000/25.
  const perm = {...late, SEQ: '14490000', NOTAM_NO: 'Y1000/25', ISSUE_TIME: '2506240000', EFFECTIVESTART: '2506240000', EFFECTIVEEND: 'PERM',
    FULL_TEXT: late.FULL_TEXT.replace('241641', '240000').replace('Y9656/25 NOTAMN', 'Y1000/25 NOTAMN').replace('B)2506280000 C)2506280600', 'B)2506240000 C)PERM')};
  const lateC = {...late, EFFECTIVESTART: '2506241641', EFFECTIVEEND: '',
    FULL_TEXT: late.FULL_TEXT.replace('Y9656/25 NOTAMN', 'Y9656/25 NOTAMC Y1000/25').replace('B)2506280000 C)2506280600', 'B)2506241641')};
  const index = buildIndex([perm, cancel, lateC]);
  assert.equal(index.stats.lateTarget, 1);
  assert.deepEqual(ids(index, T('2025-06-24T16:35:00Z'), 'UHMM'), ['Y1000/25', 'Y9997/25']);
  assert.deepEqual(ids(index, T('2025-06-24T17:00:00Z'), 'UHMM'), ['Y9997/25']);
});

test('rules: the defaults fill what is not given; an unknown name or value is refused', () => {
  const partial = buildIndex(rows, {multipart: 'separate'});
  assert.equal(partial.rules.notamcListMs, RULES.notamcListMs);
  assert.ok(ids(partial, T('2024-06-02T00:00:00Z'), 'RJJJ').includes('U1690/24'), 'NOTAMC still listed');
  assert.equal(checkRules(), RULES);
  assert.deepEqual(checkRules({letterless: 'keep'}), {...RULES, letterless: 'keep'});
  for (const bad of [{letterles: 'keep'}, {letterless: 'Keep'}, {multipart: 'split'}, {notamcListMs: '72'}, {notamcListMs: -1}, {listFrom: 'issued'}, {scope: 'international'}, {constructor: 'x'}, {toString: 1}, null]) {
    assert.throws(() => buildIndex(rows, bad), undefined, JSON.stringify(bad));
  }
  assert.throws(() => rowFacts(row('12323101'), {letterless: 'yes'}));
  assert.deepEqual(parseRule('notamcListMs=3600000'), ['notamcListMs', 3600000]);
  assert.deepEqual(parseRule('estAfterEnd=end'), ['estAfterEnd', 'end']);
  assert.throws(() => parseRule('estAfterEnd'));
  assert.throws(() => parseRule('estAfterEnd=never'));
  assert.throws(() => parseRule('constructor=1'));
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
  const points = ['2024-01-01T00:00:00Z', '2024-02-01T01:21:00Z', '2024-06-01T00:10:00Z', '2024-06-05T03:00:00Z', '2024-07-02T00:00:00Z', '2025-06-24T17:00:00Z'].map(T);
  const run = (input) => { const index = buildIndex(input); return points.map((at) => srcHash(replayAt(index, at))); };
  const first = run(rows);
  const realNow = Date.now;
  try {
    // Before every point, between them, and after all of them.
    for (const now of [T('2020-01-01T00:00:00Z'), T('2024-06-01T00:20:00Z'), T('2024-07-03T00:00:00Z'), T('2031-01-01T00:00:00Z')]) {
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

test('the counts of a run over the fixture', () => {
  const report = conversionReport(buildIndex(rows));
  assert.deepEqual(report, {
    rows: 43, skipped: {letterless: 2}, entries: 27, byPart: 4, byPiece: 3, dropped: {dupe: 1, same: 0, cut: 1, older: 1},
    partsMissing: 0, piecesMissing: 0, resent: 1, reused: 1, refFound: 11, refMissing: 4, lateTarget: 1,
    notices: 27, failed: {}, unclosed: 0,
    ends: {time: 11, perm: 1, est: 9, ufn: 1, notamc: 5}, kinds: {N: 12, R: 10, C: 5},
  });
});

test('a history checkout read from disk, and the command line', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'replay-src-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const byDay = new Map();
  for (const r of rows) { const day = `20${r.ISSUE_TIME.slice(0, 2)}/${r.ISSUE_TIME.slice(2, 4)}/${r.ISSUE_TIME.slice(4, 6)}`; if (!byDay.has(day)) byDay.set(day, []); byDay.get(day).push(r); }
  // Written newest first: the days are read in date order whatever the listing.
  for (const [day, list] of [...byDay].reverse()) {
    mkdirSync(path.join(dir, 'v1', 'aviation', day.slice(0, 7)), {recursive: true});
    writeFileSync(path.join(dir, 'v1', 'aviation', `${day}.ndjson.gz`), packDay(list));
  }
  writeFileSync(path.join(dir, 'v1', 'aviation', '2024', '01', 'notes.txt'), 'not a day');
  const read = readHistoryRows(dir);
  assert.equal(read.days, byDay.size);
  assert.deepEqual(read.rows, rows);
  assert.throws(() => readHistoryRows(path.join(dir, 'v1')), /No v1\/aviation/);

  const cli = (...args) => spawnSync(process.execPath, ['--no-warnings', '--experimental-transform-types', '--import', './runtime/register.mjs', 'history/replay-src.mjs', ...args],
    {cwd: new URL('..', import.meta.url), encoding: 'utf8'});
  const at = '2024-06-01T00:30:00Z';
  const run = cli('--dir', dir, '--rule', 'letterless=keep', '--at', at, '--at', '2024-01-01T00:00:00Z');
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.trim().split('\n');
  const head = JSON.parse(lines.slice(0, -2).join('\n'));
  assert.equal(head.days, byDay.size);
  assert.deepEqual(head.rules, {...RULES, letterless: 'keep'});
  assert.deepEqual(head.skipped, {});
  const index = buildIndex(rows, {letterless: 'keep'});
  const point = JSON.parse(lines.at(-2));
  const p = replayAt(index, T(at));
  assert.deepEqual(point, {at: '2024-06-01T00:30:00.000Z', items: p.items.length, sha256: srcHash(p),
    perLocation: Object.fromEntries(p.statuses.filter((s) => s.count).map((s) => [s.code, s.count]))});
  assert.deepEqual(JSON.parse(lines.at(-1)).perLocation, {RJNK: 2, ZSHA: 1, ZWUQ: 1, UHHH: 1});
  for (const bad of [[], ['--dir', dir, '--rule', 'multipart=split'], ['--dir', dir, '--at', 'yesterday'], ['--dir', dir, '--when', at]]) {
    const r = cli(...bad);
    assert.equal(r.status, 1, bad.join(' '));
    assert.ok(r.stderr.trim(), bad.join(' '));
  }
});
