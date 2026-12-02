import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {D1Shim} from '../runtime/d1.mjs';
import {
  myJlmSource, classifyMyJlmMedia, isMyJlmListUrl, isMyJlmPdfUrl, myJlmListUrl, myJlmCoordinates, myJlmGeometry,
  myJlmSchedule, parseMyJlmText, collectMyJlmSource, projectMyJlmPublicRecord, myJlmCollectionEnabled, MY_JLM_MAX_PDFS,
} from '../site/lib/nav-my-jlm.ts';
import {admitMyJlmCollection} from '../site/lib/nav-collection-budget.ts';
import {getNavSources, MARITIME_SOURCE_PROFILE} from '../site/lib/nav-sources.ts';
import {refreshNavSource, navPayload} from '../site/lib/nav-store.ts';

// The site's media list (titles and links of PDFs posted 2026-10-18 to 12-02, and a few earlier firing notices).
const MEDIA = JSON.parse(readFileSync(new URL('./fixtures/my-jlm/media.json', import.meta.url), 'utf8'));
// Text of five notices, with officers' names and telephone lines removed.
const TEXT = name => readFileSync(new URL(`./fixtures/my-jlm/${name}`, import.meta.url), 'utf8');
const FILES = {'P 208': 'ntm-p-208-2026.txt', 'P 210': 'ntm-p-210-2026.txt', 'P 205': 'ntm-p-205-2026.txt', 'SWK 121': 'ntm-swk-121-2026.txt', 'SWK 103': 'ntm-swk-103-2026.txt'};
const NOW = Date.UTC(2026, 11, 2, 9, 0);
const L = (s) => Date.parse(s + '+08:00');
const entries = () => MEDIA.map(classifyMyJlmMedia).filter(Boolean);
const entry = (series, number) => entries().find(e => e.series === series && e.number === number);
const migrations = new URL('../site/drizzle/', import.meta.url).pathname;
const freshDb = () => { const db = new D1Shim(path.join(mkdtempSync(path.join(tmpdir(), 'nc-')), 's.sqlite')); db.migrate(migrations); return db; };

test('only Peninsular and Sarawak military exercise notices are taken from the list', () => {
  const e = entries();
  assert.deepEqual(e.map(x => `${x.kind} ${x.series} ${x.number}/${x.year}`).sort(), [
    'amendment SWK 103/2026', 'notice P 200/2026', 'notice P 205/2026', 'notice P 208/2026', 'notice P 210/2026', 'notice SWK 121/2026', 'notice SWK 89/2026',
  ]);
  assert.equal(entry('SWK', 103).target, 'MALAYSIA NTM SWK 89/2026');
  // Buoys, cables, drilling, surveys and Sabah's untitled uploads are not read.
  const titles = MEDIA.map(m => m.title.rendered);
  assert.ok(titles.some(t => /BUOY/.test(t)) && titles.some(t => /SABAH/.test(t)));
  for (const t of ['PENINSULAR NTM 129(T) 2026 MARITIME RESCUE EXERCISE( STR), PULAU REDANG', 'RAKAMAN RFC OIL SPILL GROUND DEPLOYMENT EXERCISE 2026', 'SABAH NOTICE TO MARINERS &#8211; NTM 77 (T) 2026'])
    assert.equal(classifyMyJlmMedia({id: 1, date_gmt: '2026-11-01T00:00:00', title: {rendered: t}, source_url: 'https://www.marine.gov.my/wp-content/uploads/2026/11/x.pdf'}), null, t);
  const cancel = classifyMyJlmMedia({id: 2, date_gmt: '2025-09-22T00:00:00', title: {rendered: 'PENINSULAR NTM 104(T) 2025 MISSILE FIRING EXERCISE ( EPJ ), JOHOR EAST CANCEL'}, source_url: 'https://www.marine.gov.my/wp-content/uploads/2025/09/x.pdf'});
  assert.equal(cancel.kind, 'cancel');
  assert.equal(cancel.number, 104);
  for (const t of ['PENINSULAR NTM 107T 2026 FIRING EXERCISE ( OSTEX WEST)', 'PENINSULAR NTM 64(T) 2026 FIRING EXERCISE ( SHIELD 2026 )', '168-2025(T) – KM SRI AMAN GUN FIRING TRIAL', 'PENINSULAR NTM 126(T) 2026 RMN WARSHIP EXERCISE (KD PAHANG)'])
    assert.ok(classifyMyJlmMedia({id: 3, date_gmt: '2026-06-01T00:00:00', title: {rendered: t}, source_url: 'https://www.marine.gov.my/wp-content/uploads/2026/06/x.pdf'}), t);
});

test('only the listing request and site PDFs are requested', () => {
  const url = myJlmListUrl(NOW);
  assert.ok(isMyJlmListUrl(url));
  assert.match(url, /after=2026-11-02T00:00:00/);
  assert.ok(!isMyJlmListUrl(url + '&page=2'));
  assert.ok(!isMyJlmListUrl(url.replace('per_page=100', 'per_page=10')));
  assert.ok(!isMyJlmListUrl(url.replace('www.marine.gov.my', 'example.com')));
  assert.ok(isMyJlmPdfUrl('https://www.marine.gov.my/wp-content/uploads/2026/11/PENINSULAR-NTM-208T-2026-FIRING-EXERCISE-KUANTAN-WATERS.pdf'));
  assert.ok(!isMyJlmPdfUrl('https://www.marine.gov.my/wp-content/uploads/2026/11/x.pdf?x=1'));
  assert.ok(!isMyJlmPdfUrl('https://www.marine.gov.my/informasi/x.pdf'));
});

test('notices: number, area and local dates', () => {
  const kuantan = parseMyJlmText(TEXT(FILES['P 208']), entry('P', 208));
  assert.equal(kuantan.id, 'MALAYSIA NTM P 208/2026');
  assert.equal(kuantan.position, 'KUANTAN WATERS');
  assert.equal(kuantan.activity, '射撃訓練');
  assert.equal(kuantan.shapes.length, 1);
  assert.equal(kuantan.shapes[0].kind, 'polygon');
  assert.deepEqual(kuantan.shapes[0].points[0], [3 + 50.2 / 60, 104 + 1.5 / 60]);
  assert.deepEqual(kuantan.periods, [{start: L('2026-11-10T00:00'), end: L('2026-11-15T00:00'), precision: 'date'}]);
  assert.equal(kuantan.timeUncertain, false);

  const penang = parseMyJlmText(TEXT(FILES['P 210']), entry('P', 210));
  assert.deepEqual(penang.periods, [{start: L('2026-11-03T00:00'), end: L('2026-11-04T00:00'), precision: 'date'}]);
  const deck = parseMyJlmText(TEXT(FILES['P 205']), entry('P', 205));
  assert.equal(deck.activity, '艦上離着艦訓練');
  assert.deepEqual(deck.periods, [{start: L('2026-11-23T00:00'), end: L('2026-11-28T00:00'), precision: 'date'}]);

  const sarawak = parseMyJlmText(TEXT(FILES['SWK 121']), entry('SWK', 121));
  assert.equal(sarawak.id, 'MALAYSIA NTM SWK 121/2026');
  assert.deepEqual(sarawak.periods, [{start: L('2026-09-01T09:00'), end: L('2026-09-01T17:00')}]);
  assert.equal(sarawak.shapes[0].points.length, 5);
  assert.equal(sarawak.clearanceNm, 10);
  // The notice date under the source line is not an activity date.
  assert.ok(!sarawak.periods.some(p => p.start === L('2026-08-21T00:00')));

  const amendment = parseMyJlmText(TEXT(FILES['SWK 103']), entry('SWK', 103));
  assert.equal(amendment.amendedTarget, 'MALAYSIA NTM SWK 89/2026');
  assert.deepEqual(amendment.amendedPeriods, [{start: L('2026-08-21T00:00'), end: L('2026-08-24T00:00'), precision: 'date'}]);

  assert.throws(() => parseMyJlmText(TEXT(FILES['P 208']), entry('P', 210)), /header/);
});

test('coordinates in the forms the notices use', () => {
  assert.deepEqual(myJlmCoordinates("A Lat 03° 50.20’ N , Long 104° 01.50’ E"), [[3 + 50.2 / 60, 104 + 1.5 / 60]]);
  assert.deepEqual(myJlmCoordinates('A Lat 05° 50 00 N , Long 098° 30 00 E'), [[5 + 50 / 60, 98.5]]);
  assert.deepEqual(myJlmCoordinates(`1 2°27'24.600"N 110°19'21.600"E`), [[2 + 27 / 60 + 24.6 / 3600, 110 + 19 / 60 + 21.6 / 3600]]);
  // Two tables are two areas, never joined; a crossing ring stays as points.
  const two = myJlmGeometry(`Exercise Area : Area bounded by below points.
Point Coordinates
A Lat 04° 52.11’ N , Long 100° 06.22’ E
B Lat 04° 29.38’ N , Long 099° 45.10’ E
C Lat 04° 15.53’ N , Long 100° 17.16’ E
Point Coordinates
A Lat 04° 08.00’ N , Long 100° 15.00’ E
B Lat 04° 48.00’ N , Long 100° 15.00’ E
C Lat 04° 48.00’ N , Long 099° 55.00’ E
D Lat 04° 08.00’ N , Long 099° 55.00’ E`);
  assert.deepEqual(two.shapes.map(s => s.kind + s.points.length), ['polygon3', 'polygon4']);
  const bow = myJlmGeometry(`enclosed by imaginary lines connecting the following points:
Point Latitude Longitude
1 2°27'24.600"N 110°19'21.600"E
2 2°27'24.600"N 110°30'33.000"E
3 2°17'00.000"N 110°20'00.000"E
4 2°17'00.000"N 110°31'00.000"E`);
  assert.equal(bow.uncertain, true);
  assert.ok(bow.shapes.every(s => s.kind === 'point' && s.partialBoundary));
});

test('dates: lists, ranges, one daily window; anything else is left unknown', () => {
  const posted = L('2026-04-13T00:00');
  const list = myJlmSchedule('Date : 21st, 26th, 27th & 30th April 2026', posted);
  assert.deepEqual(list.periods.map(p => [p.start, p.end]), [[L('2026-04-21T00:00'), L('2026-04-22T00:00')], [L('2026-04-26T00:00'), L('2026-04-28T00:00')], [L('2026-04-30T00:00'), L('2026-05-01T00:00')]]);
  const daily = myJlmSchedule('carry out firing exercise, offshore Sarawak from 7th to 10th August 2026, from 9am to 6pm daily.', L('2026-07-10T00:00'));
  assert.equal(daily.periods.length, 4);
  assert.deepEqual(daily.periods[0], {start: L('2026-08-07T09:00'), end: L('2026-08-07T18:00')});
  assert.deepEqual(myJlmSchedule('Date : 30th November – 2nd December 2026', L('2026-11-20T00:00')).periods, [{start: L('2026-11-30T00:00'), end: L('2026-12-03T00:00'), precision: 'date'}]);
  assert.deepEqual(myJlmSchedule('Date : 10th November 2026, 0800H - 1700H', L('2026-11-01T00:00')).periods, [{start: L('2026-11-10T08:00'), end: L('2026-11-10T17:00')}]);
  for (const text of [
    'Date : 10th November 2026 and 20th December 2026',
    'Date : 10th November 2026 from 0800H - 1200H and 1400H - 1700H',
    'Date : 10th November 2026 at 9 AM',
    'Date : to be advised',
    'Date : 10th November 2019',
  ]) assert.equal(myJlmSchedule(text, L('2026-11-01T00:00')).timeUncertain, true, text);
});

const budget = (calls = []) => ({bodyRequests: 0, reserve: async (_k, bytes) => { calls.push(bytes); return bytes; }, finish() {}});
// A fake PDF carries its URL; the fake extractor returns the redacted text of that notice.
const fakePdf = url => new TextEncoder().encode('%PDF-1.7 ' + url);
const textOf = MEDIA_ENTRIES => async bytes => {
  const url = new TextDecoder().decode(bytes).slice(9), e = MEDIA_ENTRIES.find(x => x.url === url), f = e && FILES[`${e.series} ${e.number}`];
  if (!f) throw Error('unreadable');
  return TEXT(f);
};
function site({list = MEDIA.slice(0, 100), total = list.length, fail = false} = {}) {
  const requests = [];
  const fetcher = async (url, init) => {
    requests.push(url);
    assert.equal(init.redirect, 'manual');
    assert.deepEqual(Object.keys(init.headers), ['Accept']);
    if (fail) throw new TypeError('fetch failed');
    if (isMyJlmListUrl(url)) return new Response(JSON.stringify(list), {status: 200, headers: {'content-type': 'application/json', 'x-wp-total': String(total)}});
    if (isMyJlmPdfUrl(url)) return new Response(fakePdf(url), {status: 200, headers: {'content-type': 'application/pdf'}});
    return new Response('', {status: 404});
  };
  return {fetcher, requests};
}
const empty = () => ({items: [], status: {...myJlmSource, state: 'pending', checkedAt: null, fetchedAt: null, count: 0, pages: 0, detail: ''}});
const listed = () => MEDIA.filter(m => Date.parse(m.date_gmt + 'Z') > NOW - 30 * 86400000 || /89-2026|103-2026|121-2026/.test(m.title.rendered));

test('one listing, then at most four new PDFs, each read once', async () => {
  const list = listed(), all = list.map(classifyMyJlmMedia).filter(Boolean), extract = textOf(all);
  const s1 = site({list}), calls = [];
  const first = await collectMyJlmSource(myJlmSource, empty(), {fetcher: s1.fetcher, budget: budget(calls), now: NOW, extract});
  assert.equal(s1.requests.length, 1 + MY_JLM_MAX_PDFS);
  assert.ok(isMyJlmListUrl(s1.requests[0]));
  assert.equal(first.status.state, 'partial', 'unread notices remain for the next collection');
  const s2 = site({list});
  const second = await collectMyJlmSource(myJlmSource, first, {fetcher: s2.fetcher, budget: budget(), now: NOW + 7200000, extract});
  const pdfs = [...s1.requests, ...s2.requests].filter(isMyJlmPdfUrl);
  assert.equal(new Set(pdfs).size, pdfs.length, 'no PDF is read twice');
  assert.equal(second.status.state, 'partial', 'SWK 89 has no readable text here');
  const ids = second.items.map(n => n.id).sort();
  // SWK 121 (1 September) was read but ended more than 90 days ago, so it is not kept.
  assert.deepEqual(ids, ['MALAYSIA NTM P 205/2026', 'MALAYSIA NTM P 208/2026', 'MALAYSIA NTM P 210/2026']);
  // SWK 89 has no fixture text here and P 200 neither: they failed and are tried again later (three times at most).
  assert.match(second.status.detail, /読めなかった通報/);
  for (const n of second.items) {
    assert.equal(n.purpose, 'firing');
    assert.ok(!/TELEPHONE|EMAIL|NAME|DIRECTOR/i.test(n.text), 'no notice text is kept');
  }
  const third = await collectMyJlmSource(myJlmSource, second, {fetcher: site({list}).fetcher, budget: budget(), now: NOW + 4 * 7200000, extract});
  const fourth = await collectMyJlmSource(myJlmSource, third, {fetcher: site({list}).fetcher, budget: budget(), now: NOW + 6 * 7200000, extract});
  const s5 = site({list});
  await collectMyJlmSource(myJlmSource, fourth, {fetcher: s5.fetcher, budget: budget(), now: NOW + 8 * 7200000, extract});
  assert.equal(s5.requests.length, 1, 'after three failures a notice is not requested again');
});

test('a cancel notice removes the area; an amendment replaces the dates', async () => {
  const swk89 = MEDIA.find(m => m.title.rendered.startsWith('89-2026(T)'));
  const swk103 = MEDIA.find(m => m.title.rendered.startsWith('103-2026(T)'));
  const p208 = MEDIA.find(m => /NTM 208\(T\)/.test(m.title.rendered));
  const list = [p208, swk89, swk103];
  const sw89text = TEXT(FILES['SWK 121']).replace(/121\/2026\(T\) – KM TEGAS/, '89/2026(T) – KM SRI AMAN').replace('on 1st September 2026, from 9:00 AM to 5:00 PM', 'from 7th to 10th August 2026');
  const extract = async bytes => { const url = new TextDecoder().decode(bytes).slice(9); return url === new URL(swk89.source_url).href ? sw89text : url === new URL(swk103.source_url).href ? TEXT(FILES['SWK 103']) : TEXT(FILES['P 208']); };
  const now = Date.UTC(2026, 7, 1);
  const r = await collectMyJlmSource(myJlmSource, empty(), {fetcher: site({list}).fetcher, budget: budget(), now, extract});
  const amended = r.items.find(n => n.id === 'MALAYSIA NTM SWK 89/2026');
  assert.deepEqual(amended.validityPeriods, [{start: L('2026-08-21T00:00'), end: L('2026-08-24T00:00'), precision: 'date'}]);
  const cancel = {...p208, id: 99999, title: {rendered: 'PENINSULAR NTM 208(T) 2026 FIRING EXERCISE, KUANTAN WATERS CANCEL'}};
  const later = await collectMyJlmSource(myJlmSource, r, {fetcher: site({list: [...list, cancel]}).fetcher, budget: budget(), now: now + 7200000, extract});
  const gone = later.items.find(n => n.id === 'MALAYSIA NTM P 208/2026');
  assert.equal(gone.cancelled, true);
  assert.deepEqual(gone.shapes, []);
  assert.deepEqual(gone.validityPeriods, []);
});

test('a failed listing keeps the previous record; the public form carries facts only', async () => {
  const list = listed(), extract = textOf(list.map(classifyMyJlmMedia).filter(Boolean));
  const good = await collectMyJlmSource(myJlmSource, empty(), {fetcher: site({list}).fetcher, budget: budget(), now: NOW, extract});
  const failed = await collectMyJlmSource(myJlmSource, good, {fetcher: site({fail: true}).fetcher, budget: budget(), now: NOW + 7200000, extract});
  assert.equal(failed.status.state, 'error');
  assert.equal(failed.items, good.items);
  const pub = projectMyJlmPublicRecord(good);
  assert.deepEqual(pub.status.collection.entries.map(e => e.url), pub.items.map(n => n.sourceUrl));
  const n = pub.items.find(x => x.id === 'MALAYSIA NTM P 208/2026');
  assert.equal(n.publicProjection, 'facts-only');
  assert.equal(n.sourceCountry, 'MY');
  assert.equal(n.navareaEvidence.navarea, 'MY-NTM');
  assert.equal(n.navareaEvidence.publishedAtKind, 'website-posting');
  assert.equal(n.text, 'MALAYSIA NTM P 208/2026\n海域：KUANTAN WATERS\n内容：射撃訓練');
  // More uploads than one page: membership is not claimed.
  const big = await collectMyJlmSource(myJlmSource, empty(), {fetcher: site({list, total: 150}).fetcher, budget: budget(), now: NOW, extract});
  assert.equal(projectMyJlmPublicRecord(big).status.collection, undefined);
});

test('own allowance of five requests; stop switch keeps regional-31', async () => {
  const db = freshDb();
  const a = await admitMyJlmCollection(db, NOW);
  for (let i = 0; i < 5; i++) await a.budget.reserve('listing', 1024);
  await assert.rejects(a.budget.reserve('listing', 1024), /allowance/);
  assert.equal((await admitMyJlmCollection(db, NOW + 3600000)).admitted, false);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM reference_cache WHERE id='nav-new-collection:budget:v1'").first('n'), 0);
  assert.equal(myJlmCollectionEnabled({MY_JLM: 'off'}), false);
  assert.equal(myJlmCollectionEnabled({}), true);

  assert.equal(MARITIME_SOURCE_PROFILE, 'regional-31');
  assert.deepEqual(getNavSources().map(s => s.id), [...getNavSources('regional-30').map(s => s.id), 'my-jlm']);
  const list = listed(), extract = textOf(list.map(classifyMyJlmMedia).filter(Boolean));
  const db2 = freshDb();
  const fetcher = site({list}).fetcher;
  // nav-store uses the real PDF reader; give it the saved record through a direct collection instead.
  const record = await collectMyJlmSource(myJlmSource, empty(), {fetcher, budget: budget(), now: Date.now(), extract});
  await db2.prepare('INSERT INTO nav_sources (id, data) VALUES (?, ?)').bind('my-jlm', JSON.stringify(record)).run();
  let payload = await navPayload(db2);
  assert.equal(payload.maritimeContract.profile, 'regional-31');
  assert.equal(payload.sources.length, 31);
  assert.equal(payload.items.filter(n => n.sourceId === 'my-jlm').length, record.items.length);
  const saved = process.env.MY_JLM;
  process.env.MY_JLM = 'off';
  let requested = 0;
  try {
    const stopped = await refreshNavSource(db2, 'my-jlm', async () => { requested++; throw Error('no'); }, true);
    assert.equal(requested, 0);
    assert.equal(stopped.items.length, 0);
  } finally { if (saved === undefined) delete process.env.MY_JLM; else process.env.MY_JLM = saved; }
  payload = await navPayload(db2);
  const row = payload.sources.find(s => s.id === 'my-jlm');
  assert.equal(row.count, 0);
  assert.deepEqual(row.collection.entries, []);
  assert.equal(payload.maritimeContract.profile, 'regional-31');
});

const sarawak = (dates) => TEXT(FILES['SWK 121']).replace(/121\/2026\(T\) – KM TEGAS/, '89/2026(T) – KM SRI AMAN').replace('on 1st September 2026, from 9:00 AM to 5:00 PM', dates);
async function amendedRun(originalText, previousRecord) {
  const swk89 = MEDIA.find(m => m.title.rendered.startsWith('89-2026(T)'));
  const swk103 = MEDIA.find(m => m.title.rendered.startsWith('103-2026(T)'));
  const extract = async bytes => new TextDecoder().decode(bytes).slice(9) === new URL(swk89.source_url).href ? originalText : TEXT(FILES['SWK 103']);
  return collectMyJlmSource(myJlmSource, previousRecord ?? empty(), {fetcher: site({list: [swk89, swk103]}).fetcher, budget: budget(), now: Date.UTC(2026, 7, 1), extract});
}

test('new dates of an amendment keep the daily window of the notice they amend', async () => {
  const timed = await amendedRun(sarawak('from 7th to 10th August 2026, from 9am to 6pm daily'));
  const n = timed.items.find(x => x.id === 'MALAYSIA NTM SWK 89/2026');
  assert.deepEqual(n.validityPeriods, [21, 22, 23].map(d => ({start: L(`2026-08-${d}T09:00`), end: L(`2026-08-${d}T18:00`)})));
  assert.equal(n.timeUncertain, false);
  // Unknown times in the original: the new days are kept, the times stay uncertain.
  const unknown = await amendedRun(sarawak('from 7th to 10th August 2026, from 9am to 6pm and 8pm to 10pm'));
  const u = unknown.items.find(x => x.id === 'MALAYSIA NTM SWK 89/2026');
  assert.deepEqual(u.validityPeriods, [{start: L('2026-08-21T00:00'), end: L('2026-08-24T00:00'), precision: 'date'}]);
  assert.equal(u.timeUncertain, true);
  assert.equal(u.navareaEvidence.activityComplete, false);
  // A record saved before windows were kept: the window is read from its periods.
  const swk89 = MEDIA.find(m => m.title.rendered.startsWith('89-2026(T)'));
  const once = await collectMyJlmSource(myJlmSource, empty(), {fetcher: site({list: [swk89]}).fetcher, budget: budget(), now: Date.UTC(2026, 7, 1), extract: async () => sarawak('from 7th to 10th August 2026, from 9am to 6pm daily')});
  const legacy = {...once, items: once.items.map(x => ({...x, myJlm: {...x.myJlm, window: undefined}}))};
  delete legacy.items[0].myJlm.window;
  const later = await amendedRun(TEXT(FILES['SWK 121']), legacy);
  assert.deepEqual(later.items.find(x => x.id === 'MALAYSIA NTM SWK 89/2026').validityPeriods[0], {start: L('2026-08-21T09:00'), end: L('2026-08-21T18:00')});
});

test('a replaced upload (new modified time) is read again; an unchanged one is not', async () => {
  const p208 = MEDIA.find(m => /NTM 208\(T\)/.test(m.title.rendered));
  const extract = textOf([classifyMyJlmMedia(p208)]);
  const s1 = site({list: [p208]});
  const first = await collectMyJlmSource(myJlmSource, empty(), {fetcher: s1.fetcher, budget: budget(), now: NOW, extract});
  assert.equal(s1.requests.filter(isMyJlmPdfUrl).length, 1);
  assert.equal(first.myJlm.seen[p208.id].modified, p208.modified_gmt);
  const s2 = site({list: [p208]});
  const same = await collectMyJlmSource(myJlmSource, first, {fetcher: s2.fetcher, budget: budget(), now: NOW + 7200000, extract});
  assert.equal(s2.requests.filter(isMyJlmPdfUrl).length, 0);
  const s3 = site({list: [{...p208, modified_gmt: '2026-11-07T01:00:00'}]});
  const reread = await collectMyJlmSource(myJlmSource, same, {fetcher: s3.fetcher, budget: budget(), now: NOW + 2 * 7200000, extract});
  assert.equal(s3.requests.filter(isMyJlmPdfUrl).length, 1);
  assert.equal(reread.myJlm.seen[p208.id].modified, '2026-11-07T01:00:00');
  assert.equal(reread.myJlm.seen[p208.id].attempts, 1);
  // A record saved before modified times were kept is not read again; the time is filled in.
  const legacy = {...first, myJlm: {...first.myJlm, seen: {[p208.id]: {...first.myJlm.seen[p208.id], modified: undefined}}}};
  const s4 = site({list: [p208]});
  const filled = await collectMyJlmSource(myJlmSource, legacy, {fetcher: s4.fetcher, budget: budget(), now: NOW + 7200000, extract});
  assert.equal(s4.requests.filter(isMyJlmPdfUrl).length, 0);
  assert.equal(filled.myJlm.seen[p208.id].modified, p208.modified_gmt);
});
