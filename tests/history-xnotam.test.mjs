// The past-NOTAM backfill (history/), against a fake of the Korean AIM search.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {
  collectorCodes, groupsOf, searchBody, parsePage, row, issueIso, dayRows, dayPath, packDay, unpackDay, nextDay, robotsAllows,
} from '../history/xnotam.mjs';
import {client, readGroup, oldestDay, backfill, readState, writeState, waitAfterStop, frontDay, Refused, Final} from '../history/backfill.mjs';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'hist-'));
const yymmdd = (day) => day.slice(2, 4) + day.slice(5, 7) + day.slice(8, 10);

/** A fake source: `perDay(day, code)` rows per location per day (0 before `oldest`). */
function source({oldest = '2024-06-03', perDay = () => 3, robots = 'User-agent: Googlebot\nDisallow: /xNotam/searchALLNotam.do\n', refuseAfter = Infinity, edgeRow = false, startInclusive = true, ignorePage = false} = {}) {
  let seq = 1000, calls = 0;
  const made = new Map();
  const rowsFor = (day, code) => {
    const key = `${day}|${code}`;
    if (!made.has(key)) {
      const n = day < oldest ? 0 : perDay(day, code);
      const rows = [];
      for (let i = 0; i < n; i++) {
        const hh = String(i % 24).padStart(2, '0');
        rows.push({SEQ: String(seq++), AIS_TYPE: 'X', SERIES: 'A', NOTAM_NO: `A${i}/24`, LOCATION: code, FIR: code, QCODE: 'QWRLW', ISSUE_TIME: `${yymmdd(day)}${hh}00`, EFFECTIVESTART: `${yymmdd(day)}${hh}00`, EFFECTIVEEND: 'PERM', ECODE: 'TEXT', FULL_TEXT: `(A${i}/24 NOTAMN\nA)${code} E)TEXT ${i})`, QCODE_MEAN: 'x'});
      }
      if (edgeRow && n) rows.push({...rows[0], SEQ: String(seq++), ISSUE_TIME: `${yymmdd(nextDay(day))}0000`});
      made.set(key, rows);
    }
    return made.get(key);
  };
  const fetcher = async (url, init = {}) => {
    calls++;
    if (url.endsWith('/robots.txt')) return new Response(robots, {status: 200});
    if (calls > refuseAfter) return new Response('no', {status: 403});
    const p = new URLSearchParams(init.body);
    const codes = p.get('sch_airport').split(',');
    if (codes.length > 20) return new Response('{"error":"TOO_MANY_AIRPORTS"}', {status: 400});
    const day = p.get('sch_from_date');
    assert.equal(p.get('sch_to_date'), nextDay(day));
    // A row issued at 00:00 is in both windows that touch it when the start is inclusive.
    const prev = new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10);
    const carried = startInclusive ? codes.flatMap((c) => rowsFor(prev, c)).filter((r) => r.ISSUE_TIME === `${yymmdd(day)}0000`) : [];
    const all = [...carried, ...codes.flatMap((c) => rowsFor(day, c))].sort((a, b) => Number(b.SEQ) - Number(a.SEQ));
    const page = ignorePage ? 1 : Number(p.get('ibpage') || 1), size = 100;
    return new Response(JSON.stringify({Total: all.length, DATA: all.slice((page - 1) * size, page * size)}), {status: 200});
  };
  return {fetcher, get calls() { return calls; }, rowsFor};
}
const quick = (fetcher) => client({fetcher, sleep: async () => {}, gap: 0, waits: [0, 0]});

test('the collector locations: 80 codes in groups of at most 20', () => {
  const codes = collectorCodes();
  assert.equal(codes.length, 80);
  assert.equal(codes[0], 'RJJJ');
  assert.ok(codes.includes('UHMA') && codes.includes('ZKKP'));
  assert.deepEqual(groupsOf(codes).map((g) => g.length), [20, 20, 20, 20]);
});

test('the search form: one day from 00:00 to the next 00:00, page and size', () => {
  const b = searchBody({day: '2024-12-31', codes: ['RJJJ', 'RKRR'], page: 3});
  assert.equal(b.get('sch_from_date'), '2024-12-31');
  assert.equal(b.get('sch_to_date'), '2025-01-01');
  assert.equal(b.get('sch_from_time') + b.get('sch_to_time'), '00000000');
  assert.equal(b.get('sch_airport'), 'RJJJ,RKRR');
  assert.equal(b.get('sch_inorout'), 'I');
  assert.equal(b.get('ibpage'), '3');
  assert.equal(b.get('onepagerow'), '100');
  assert.throws(() => searchBody({day: '2024-12-31', codes: Array(21).fill('RJJJ')}));
  assert.throws(() => searchBody({day: '24-12-31', codes: ['RJJJ']}));
});

test('pages and rows: only the listed fields, as strings; no text is refused', () => {
  const {total, rows} = parsePage(JSON.stringify({Total: 1, DATA: [{SEQ: 5, FULL_TEXT: 'x', QCODE_MEAN: 'dropped', EFFECTIVEEND: null}]}));
  assert.equal(total, 1);
  assert.deepEqual(Object.keys(rows[0]).length, 12);
  assert.equal(rows[0].SEQ, '5');
  assert.equal(rows[0].EFFECTIVEEND, '');
  assert.equal(rows[0].QCODE_MEAN, undefined);
  assert.throws(() => parsePage('<html>'), /not JSON/);
  assert.throws(() => parsePage('{"DATA":[]}'), /unexpected shape/);
  assert.throws(() => row({SEQ: '1', FULL_TEXT: ' '}), /without text/);
  assert.equal(issueIso('2406012325'), '2024-06-01T23:25:00Z');
});

test('a day: deduplicated, sorted by SEQ, the next 00:00 left out, other days refused', () => {
  const r = (SEQ, t) => ({SEQ, ISSUE_TIME: t, FULL_TEXT: 'x'});
  const rows = dayRows('2024-06-01', [r('10', '2406012359'), r('9', '2406010000'), r('10', '2406012359'), r('11', '2406020000')]);
  assert.deepEqual(rows.map((x) => x.SEQ), ['9', '10']);
  assert.throws(() => dayRows('2024-06-01', [r('1', '2405312359')]), /not on 2024-06-01/);
  assert.equal(dayPath('2024-06-01'), 'v1/aviation/2024/06/01.ndjson.gz');
  assert.deepEqual(unpackDay(packDay(rows)), rows);
  assert.equal(nextDay('2024-02-28'), '2024-02-29');
});

test('robots.txt: a Googlebot-only rule does not apply; a rule for all does', () => {
  const g = 'User-agent: Googlebot\nDisallow: /xNotam/searchALLNotam.do\n';
  assert.equal(robotsAllows(g, '/xNotam/searchAllNotam.do'), true);
  assert.equal(robotsAllows('User-agent: *\nDisallow: /xNotam/\n', '/xNotam/searchAllNotam.do'), false);
  assert.equal(robotsAllows('User-agent: *\nDisallow: /xNotam/\nAllow: /xNotam/searchAllNotam.do\n', '/xNotam/searchAllNotam.do'), true);
  assert.equal(robotsAllows('User-agent: notam-archive\nDisallow: /\n\nUser-agent: *\nAllow: /\n', '/x'), false);
  assert.equal(robotsAllows('', '/x'), true);
});

test('a group across pages is complete only when its rows match Total', async () => {
  const src = source({perDay: () => 130});
  const got = await readGroup(quick(src.fetcher), '2024-06-05', ['RJJJ', 'RJTY']);
  assert.equal(got.total, 260);
  assert.equal(got.rows.length, 260);
  // A source whose pages repeat rows never reaches Total: refused.
  const repeat = async () => new Response(JSON.stringify({Total: 150, DATA: Array.from({length: 100}, (_, i) => ({SEQ: String(i), FULL_TEXT: 'x', ISSUE_TIME: '2406050000'}))}));
  await assert.rejects(readGroup(quick(repeat), '2024-06-05', ['RJJJ']), /read 100 distinct rows of Total 150/);
});

test('the oldest day is found by halving', async () => {
  const src = source({oldest: '2024-05-17'});
  assert.equal(await oldestDay(quick(src.fetcher), {from: '2023-06-01', end: '2026-12-03'}), '2024-05-17');
  assert.ok(src.calls < 20, `${src.calls} requests`);
  const all = source({oldest: '2020-01-01'});
  assert.equal(await oldestDay(quick(all.fetcher), {from: '2023-06-01', end: '2026-12-03'}), '2023-06-01');
});

test('a backfill run: oldest first, a file and a state row per day, then done', async () => {
  const dir = tmp(), src = source({oldest: '2026-11-29', edgeRow: true});
  const codes = collectorCodes();
  const r = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), end: '2026-12-03', codes});
  assert.equal(r.stopped, null);
  assert.equal(r.state.firstDay, '2026-11-29');
  assert.equal(r.days, 5);
  assert.equal(r.state.done, true);
  assert.equal(r.more, false);
  const rows = unpackDay(readFileSync(path.join(dir, dayPath('2026-11-29'))));
  assert.equal(rows.length, 80 * 3, 'the row issued at the next 00:00 is not in this day');
  const {at, ...counts} = r.state.days['2026-11-29'];
  assert.deepEqual(counts, {rows: 240, totals: [80, 80, 80, 80]});
  assert.ok(Date.parse(at) > 0);
  // The rows issued at 11-30 00:00 are in 11-30's file.
  const next = unpackDay(readFileSync(path.join(dir, dayPath('2026-11-30'))));
  assert.equal(next.filter((x) => x.ISSUE_TIME === '2611300000').length, 80 + 80);
  assert.ok(!existsSync(path.join(dir, dayPath('2026-11-28'))));
  // A done backfill reads nothing more.
  const before = src.calls;
  const again = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), end: '2026-12-03', codes});
  assert.equal(again.days, 0);
  assert.equal(src.calls, before);
});

test('a run stops at its time budget and the next run goes on from the state', async () => {
  const dir = tmp(), src = source({oldest: '2026-11-25'});
  let t = 0;
  const now = () => (t += 1000);
  const first = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), now, budgetMs: 15000, end: '2026-12-03'});
  assert.equal(first.more, true);
  assert.ok(first.days >= 1 && first.days < 9, `${first.days} days`);
  const second = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), end: '2026-12-03'});
  assert.equal(first.days + second.days, 9);
  assert.equal(readState(dir).done, true);
});

test('a refusal stops the run and keeps the days already read', async () => {
  const dir = tmp(), src = source({oldest: '2026-11-25', refuseAfter: 30});
  const r = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), end: '2026-12-03'});
  assert.match(r.stopped, /refused: search answered 403/);
  assert.equal(r.more, false);
  const s = readState(dir);
  assert.ok(s.next > '2026-11-25' || s.next === s.firstDay);
  for (const day of Object.keys(s.days)) assert.ok(existsSync(path.join(dir, dayPath(day))));
  assert.match(s.stopped.reason, /403/);
});

test('robots.txt that disallows the search stops before any search', async () => {
  const dir = tmp(), src = source({robots: 'User-agent: *\nDisallow: /xNotam/\n'});
  const r = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), end: '2026-12-03'});
  assert.match(r.stopped, /robots/);
  assert.equal(src.calls, 1);
});

test('the client waits between requests and retries a failure, not a refusal', async () => {
  const waits = [];
  let t = 0, n = 0;
  const flaky = async () => (++n < 3 ? new Response('busy', {status: 503}) : new Response('{"Total":0,"DATA":[]}'));
  const c = client({fetcher: flaky, sleep: async (ms) => { waits.push(ms); t += ms; }, now: () => t, gap: 5000, waits: [30000, 120000]});
  assert.equal((await c.page({day: '2024-06-01', codes: ['RJJJ'], page: 1})).total, 0);
  assert.deepEqual(waits, [30000, 120000], "a retry wait longer than the gap needs no extra gap");
  const refuse = client({fetcher: async () => new Response('', {status: 429}), sleep: async () => {}, gap: 0, waits: [0, 0]});
  await assert.rejects(refuse.page({day: '2024-06-01', codes: ['RJJJ'], page: 1}), Refused);
  const moved = client({fetcher: async () => new Response('', {status: 302, headers: {location: '/login'}}), sleep: async () => {}, gap: 0, waits: [0]});
  await assert.rejects(moved.page({day: '2024-06-01', codes: ['RJJJ'], page: 1}), Refused);
});

test('a source that ignores the page number stops after the first repeated page', async () => {
  const src = source({perDay: () => 130, ignorePage: true});
  await assert.rejects(readGroup(quick(src.fetcher), '2024-06-05', ['RJJJ', 'RJTY']), /read 100 distinct rows of Total 260/);
  assert.equal(src.calls, 2);
});

test('an empty day for the RJJJ group is a fault: nothing is written for it', async () => {
  const dir = tmp(), src = source({oldest: '2026-12-01', perDay: (day, code) => (day === '2026-12-02' && code.startsWith('R') && code < 'RK') || (day === '2026-12-02' && code.startsWith('RO')) ? 0 : 2});
  const codes = collectorCodes();
  const r = await backfill({dir, search: quick(src.fetcher), sleep: async () => {}, end: '2026-12-03', codes});
  assert.match(r.stopped, /2026-12-02: no NOTAMs at all for the group with RJJJ/);
  assert.equal(r.state.next, '2026-12-02');
  assert.ok(!existsSync(path.join(dir, dayPath('2026-12-02'))));
  assert.equal(r.more, true, 'a run that read days and then failed hands over once');
  // The run it starts reads at once (no wait), finds the same fault, and then waits.
  const calls = src.calls;
  const next = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), end: '2026-12-03', codes});
  assert.equal(next.waiting, false);
  assert.ok(src.calls > calls);
  assert.equal(next.more, false);
  assert.equal(next.state.stopped.count, 2);
  assert.equal(next.state.stopped.retryNow, false);
  assert.equal((await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), end: '2026-12-03', codes})).waiting, true);
});

test('an empty group other than RJJJ\'s is asked again before the day is written', async () => {
  const dir = tmp(), slept = [];
  let asked = 0;
  const src = source({oldest: '2026-12-03', perDay: (day, code) => (code === 'UHMA' ? 0 : code.startsWith('UH') || code.startsWith('UE') || code.startsWith('UI') || code.startsWith('RP') || code.startsWith('ZK') || code.startsWith('RK') ? 0 : 1)});
  const fetcher = async (url, init) => { if (init?.body && new URLSearchParams(init.body).get('sch_airport').includes('UHMA')) asked++; return src.fetcher(url, init); };
  const r = await backfill({dir, search: quick(fetcher), sleep: async (ms) => { slept.push(ms); }, end: '2026-12-03'});
  assert.equal(r.stopped, null);
  assert.equal(asked, 2);
  assert.deepEqual(slept, [60000]);
  assert.equal(r.state.days['2026-12-03'].totals[3], 0);
});

test('rows issued at 00:00 that the next window leaves out stop the backfill', async () => {
  const dir = tmp(), src = source({oldest: '2026-12-01', edgeRow: true, startInclusive: false});
  const r = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), end: '2026-12-03'});
  assert.match(r.stopped, /2026-12-02: rows issued at 00:00 .* are missing/);
  assert.equal(r.state.next, '2026-12-02');
});

test('after a stop, runs wait (longer after a refusal) and stop for good after 8 in a row', async () => {
  assert.equal(waitAfterStop(null), 0);
  assert.equal(waitAfterStop({count: 1}), 3 * 3600000);
  assert.equal(waitAfterStop({count: 2}), 6 * 3600000);
  assert.equal(waitAfterStop({count: 5}), 24 * 3600000);
  assert.equal(waitAfterStop({count: 1, refused: true}), 24 * 3600000);
  assert.equal(waitAfterStop({count: 8}), Infinity);
  const dir = tmp(), src = source({oldest: '2026-11-25', refuseAfter: 30});
  let t = Date.parse('2026-12-11T00:00:00Z');
  const now = () => t;
  const first = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), now, end: '2026-12-03'});
  assert.match(first.stopped, /refused/);
  assert.equal(first.state.stopped.count, 1);
  assert.equal(first.state.stopped.refused, true);
  assert.equal(first.more, false, 'no handover after a refusal');
  const calls = src.calls, saved = readFileSync(path.join(dir, 'v1/state.json'), 'utf8');
  t += 12 * 3600000;
  const waiting = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), now, end: '2026-12-03'});
  assert.equal(waiting.waiting, true);
  assert.equal(src.calls, calls, 'no request while waiting');
  assert.equal(readFileSync(path.join(dir, 'v1/state.json'), 'utf8'), saved, 'the state is not rewritten while waiting');
  t += 13 * 3600000;
  const again = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), now, end: '2026-12-03'});
  assert.equal(again.state.stopped.count, 2, 'the source still refuses');
  // Eight stops in a row: stopped for good.
  const s = readState(dir); s.stopped.count = 8; writeState(dir, s);
  t += 1000 * 3600000;
  const stuck = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), now, end: '2026-12-03'});
  assert.equal(stuck.waiting, true);
  assert.match(stuck.stopped, /after 8 stops in a row/);
});

test('a run started with retry reads within the wait, but not after 8 stops in a row', async () => {
  const dir = tmp(), src = source({oldest: '2026-11-25', refuseAfter: 30});
  let t = Date.parse('2026-12-11T00:00:00Z');
  const now = () => t;
  await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), now, end: '2026-12-03'});
  const calls = src.calls;
  t += 3600000;
  const still = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), now, retry: true, end: '2026-12-03'});
  assert.notEqual(still.waiting, true);
  assert.ok(src.calls > calls, 'it asks the source again');
  // Once the source answers again, the retried run reads the rest.
  const fixed = source({oldest: '2026-11-25'});
  const retried = await backfill({dir, sleep: async () => {}, search: quick(fixed.fetcher), now, retry: true, end: '2026-12-03'});
  assert.ok(retried.days > 0);
  assert.equal(retried.state.done, true);
  assert.equal(retried.state.stopped, null);
  const s = readState(dir); s.done = false; s.stopped = {...still.state.stopped, count: 8}; writeState(dir, s);
  const stuck = await backfill({dir, sleep: async () => {}, search: quick(fixed.fetcher), now, retry: true, end: '2026-12-03'});
  assert.equal(stuck.waiting, true);
});

test('days near the source\'s 3-year retention are skipped on record, not read in part', async () => {
  assert.equal(frontDay(Date.parse('2026-12-11T00:00:00Z')), '2023-12-19');
  const dir = tmp(), src = source({oldest: '2023-12-01'});
  const now = () => Date.parse('2026-12-11T00:00:00Z');
  const r = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), now, end: '2023-12-24'});
  assert.equal(r.stopped, null);
  assert.equal(r.state.firstDay, '2023-12-01');
  assert.equal(r.days, 6);
  assert.deepEqual(r.state.skipped.map((x) => [x.from, x.to]), [['2023-12-01', '2023-12-18']]);
  assert.ok(!existsSync(path.join(dir, dayPath('2023-12-18'))));
  assert.ok(existsSync(path.join(dir, dayPath('2023-12-19'))));
  assert.equal(r.state.days['2023-12-19'].at, '2026-12-11T00:00:00.000Z');
  assert.equal(r.state.done, true);
});

test('a skip after a stop keeps its reason; a day read before the rule is marked; the skip ends at the end day', async () => {
  // The state as the first live run left it: 2023-12-11 read, stopped on 12-12.
  const dir = tmp(), src = source({oldest: '2023-12-01'});
  writeState(dir, {codes: collectorCodes(), firstDay: '2023-12-11', next: '2023-12-12', end: '2023-12-15', edge: [], done: false,
    days: {'2023-12-11': {rows: 134, totals: [53, 28, 37, 16]}},
    stopped: {at: '2026-12-10T21:56:07.000Z', reason: 'failed: 2023-12-12 short', refused: false, retryNow: false, count: 2}});
  const now = () => Date.parse('2026-12-11T00:00:00Z');
  const r = await backfill({dir, sleep: async () => {}, search: quick(src.fetcher), now, retry: true, end: '2023-12-15'});
  assert.equal(r.days, 0);
  assert.equal(r.state.done, true);
  assert.deepEqual(r.state.skipped, [{from: '2023-12-12', to: '2023-12-15', at: '2026-12-11T00:00:00.000Z', reason: 'within 8 days of the source\'s 3-year retention', after: 'failed: 2023-12-12 short'}]);
  assert.equal(r.state.days['2023-12-11'].atFront, '2026-12-11T00:00:00.000Z');
  assert.equal(r.state.stopped, null, 'a skip to the end leaves no stop behind');
});

test('in a chain, a run sleeps through the wait (up to its limit) and every stop hands over until 8 in a row', async () => {
  const dir = tmp();
  let t = Date.parse('2026-12-11T00:00:00Z');
  const now = () => t, slept = [];
  const sleep = async (ms) => { slept.push(ms); t += ms; };
  // A source that fails every time: each run stops and still hands over.
  const failing = client({fetcher: async () => { throw new TypeError('fetch failed'); }, sleep: async () => {}, gap: 0, waits: [0, 0]});
  const first = await backfill({dir, sleep, search: failing, now, waitMaxMs: 270 * 60000, end: '2026-12-03'});
  assert.match(first.stopped, /fetch failed/);
  assert.equal(first.more, true, 'a failure with no day read still hands over');
  // The next run is within the 3 h wait: it sleeps the rest (less the slack), then reads.
  t += 60000;
  const second = await backfill({dir, sleep, search: failing, now, waitMaxMs: 270 * 60000, end: '2026-12-03'});
  assert.equal(slept.at(-1), 3 * 3600000 - 60000, 'a chain sleeps the whole wait');
  assert.equal(second.state.stopped.count, 2);
  assert.equal(second.more, true);
  // A wait longer than the limit: sleep the limit and hand over without reading.
  const third = await backfill({dir, sleep, search: failing, now, waitMaxMs: 60 * 60000, end: '2026-12-03'});
  assert.equal(slept.at(-1), 60 * 60000);
  assert.equal(third.waiting, true);
  assert.equal(third.more, true);
  assert.equal(third.state.stopped.count, 2, 'no request while waiting');
  // Stopped for good after 8: no sleep, no handover.
  const s = readState(dir); s.stopped.count = 8; writeState(dir, s);
  const n = slept.length;
  const stuck = await backfill({dir, sleep, search: failing, now, waitMaxMs: 270 * 60000, end: '2026-12-03'});
  assert.equal(stuck.more, false);
  assert.equal(slept.length, n);
  // Once the source answers, the chain reads to the end.
  const s2 = readState(dir); s2.stopped.count = 3; writeState(dir, s2);
  const src = source({oldest: '2026-11-25'});
  const back = await backfill({dir, sleep, search: quick(src.fetcher), now, waitMaxMs: 24 * 3600000, end: '2026-12-03'});
  assert.equal(back.state.done, true);
  assert.equal(back.more, false);
  assert.equal(back.state.stopped, null);
});

test('a 4xx other than a refusal is not retried', async () => {
  let n = 0;
  const c = client({fetcher: async () => { n++; return new Response('bad', {status: 400}); }, sleep: async () => {}, gap: 0, waits: [0, 0]});
  await assert.rejects(c.page({day: '2024-06-01', codes: ['RJJJ'], page: 1}), Final);
  assert.equal(n, 1);
});

test('robots.txt rules with * and $', () => {
  assert.equal(robotsAllows('User-agent: *\nDisallow: /*.do\n', '/xNotam/searchAllNotam.do'), false);
  assert.equal(robotsAllows('User-agent: *\nDisallow: /*.do$\n', '/xNotam/searchAllNotam.do'), false);
  assert.equal(robotsAllows('User-agent: *\nDisallow: /*.do$\n', '/xNotam/searchAllNotam.do?x=1'), true);
  assert.equal(robotsAllows('User-agent: *\nDisallow: /x*/\nAllow: /xNotam/searchAllNotam.do\n', '/xNotam/searchAllNotam.do'), true);
});
