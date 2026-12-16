import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {bureaus, listSize, listRows, listTemplateRows, articleRow, articleRedirect, dayPath, unpackDay, pageUrl, BUREAU_IDS} from '../history/cn-msa.mjs';
import {backfill, client, readState, waitAfterStop, MAX_STOPS, MAX_BACK, LATE_LIMIT, FAIL_RUNS, UNREAD_LIMIT, STALE_MS} from '../history/cn-backfill.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/cn-msa/${name}`, import.meta.url), 'utf8');
const SH = bureaus().find((b) => b.id === 'sh');
const LN = bureaus().find((b) => b.id === 'ln');

test('every list of www.msa.gov.cn the collector reads is read, the inland ones too', () => {
  assert.equal(bureaus().length, 16);
  for (const id of ['ln', 'sh', 'hn', 'cj', 'js-local', 'jx-local']) assert.ok(BUREAU_IDS.includes(id));
  const jx = bureaus().find((b) => b.id === 'jx-local');
  assert.equal(pageUrl(jx.url, 2), jx.url.replace('index.html', 'index_2.html'));
  assert.equal(pageUrl(SH.url, 1), SH.url);
  assert.equal(pageUrl(SH.url, 115), SH.url.replace('index.jhtml', 'index_115.jhtml'));
});

test('a real list page (Shanghai, page 115 on 2026-12-11) gives 20 dated rows, newest first', () => {
  const html = fixture('sh-list-115.html');
  assert.deepEqual(listSize(html), {count: 7845, limit: 20, pages: 393, curr: 115});
  const rows = listRows(html, SH.url);
  assert.equal(rows.length, 20);
  assert.ok(rows.every((r) => /^https:\/\/www\.msa\.gov\.cn\/html\/cnmsa\/hxaq\/article\/2024\//.test(r.url) && r.date));
  assert.ok(rows.every((r, i) => i === 0 || r.date <= rows[i - 1].date));
  assert.equal(rows[0].date, '2024-12-06');
  assert.equal(rows.at(-1).date, '2024-11-30');
});

test('a real article (Liaoning LN463/24) is stored with its number, time and full text', async () => {
  const row = await articleRow(fixture('ln-article.html'), {url: 'https://www.msa.gov.cn/html/cnmsa/hxaq/article/2024/a.html', title: 'MAN OVERBOARD——LN463/24', date: '2024-12-06', raw: '2024-12-06'}, LN);
  assert.equal(row.status, 'read');
  assert.equal(row.ownId, 'LN463/2024');
  assert.equal(row.kind, 'notice');
  assert.equal(row.publication.raw, '2024-12-06 22:19');
  assert.match(row.text, /^LN463\/24 BOHAI SEA .*39-25\.5N 120-28\.4E/);
  const bulletin = await articleRow(fixture('sh-article.html'), {url: 'https://www.msa.gov.cn/html/cnmsa/hxaq/article/2024/b.html', title: '东海，截至2024年12月5日2400时，仍有效的航行警告-东部航警21/24', date: '2024-12-06', raw: '2024-12-06'}, SH);
  assert.equal(bulletin.kind, 'bulletin');
  assert.match(bulletin.text, /仍有效的航行警告/);
});

// A small site: lists of `limit` rows a page, newest first, in the CMS's own form.
function site(lists, {limit = 2, articles = {}} = {}) {
  const calls = [];
  const listHtml = (rows, n) => `<html><head><script>var pageParam = {}; pageParam.curr = ${n}; pageParam.count = ${rows.length}; pageParam.limit = ${limit};</script></head><body><ul class="list">${
    rows.slice((n - 1) * limit, n * limit).map((r) => `<li><a href="/html/cnmsa/hxaq/article/${(r.date || '2024').slice(0, 4)}/${r.id}.html" title="${r.title}">${r.title}</a><span>${r.date || ''}</span></li>`).join('')
  }</ul></body></html>`;
  const fetcher = async (url) => {
    calls.push(url);
    const res = (status, body = '', location = null) => ({status, headers: {get: (k) => (k === 'location' ? location : null)}, text: async () => body});
    if (url.endsWith('/robots.txt')) return res(404);
    for (const [base, rows] of Object.entries(lists)) {
      const m = url.match(/index(?:_(\d+))?\.jhtml$/);
      if (m && url.startsWith(base.replace(/index\.jhtml$/, ''))) return res(200, listHtml(rows, Number(m[1] || 1)));
    }
    const id = url.match(/\/(\w+)\.html$/)?.[1] || url.match(/^https:\/\/www\.msa\.gov\.cn\/(\w+)\.jhtml$/)?.[1];
    const given = url.endsWith('.jhtml') ? articles[`${id}.jhtml`] : articles[id];
    const article = typeof given === 'function' ? given() : given;
    if (typeof article === 'number') return res(article);
    if (article) return res(article.status, article.body, article.location);
    for (const rows of Object.values(lists)) {
      const r = rows.find((x) => x.id === id);
      if (r) return res(200, `<html><head><meta name="PubDate" content="${r.date} 10:00"></head><body><div class="ch_p">${r.title}，东海，希各航船注意。</div></body></html>`);
    }
    return res(404);
  };
  return {fetcher, calls};
}
const row = (id, date, n) => ({id, date, title: `作业—沪航警${n}/24`});
const quiet = (fetcher, clock) => client({fetcher: async (...a) => { clock.t += 1000; return fetcher(...a); }, sleep: async (ms) => { clock.t += ms; }, now: () => clock.t, gap: 0, waits: []});
const read = (dir, day) => (existsSync(path.join(dir, dayPath(day))) ? unpackDay(readFileSync(path.join(dir, dayPath(day)))) : null);
const sources = [SH, LN];

test('days are written newest first, each once every list is read past it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const lists = {
    [SH.url]: [row('a5', '2024-12-04', 5), row('a4', '2024-12-03', 4), row('a3', '2024-12-03', 3), row('a2', '2024-12-02', 2), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)],
    [LN.url]: [row('b2', '2024-12-02', 12), row('b1', '2024-11-29', 11)],
  };
  const {fetcher} = site(lists);
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources, end: '2024-12-03', from: '2024-12-01'});
  assert.equal(r.stopped, null);
  assert.equal(r.days, 3);
  assert.equal(r.state.done, true);
  assert.deepEqual(read(dir, '2024-12-03').map((x) => x.url.match(/(\w+)\.html$/)[1]), ['a4', 'a3']);
  assert.deepEqual(read(dir, '2024-12-02').map((x) => x.url.match(/(\w+)\.html$/)[1]).sort(), ['a2', 'b2']);
  assert.deepEqual(read(dir, '2024-12-01').map((x) => x.url.match(/(\w+)\.html$/)[1]), ['a1']);
  assert.equal(read(dir, '2024-12-04'), null);
  assert.ok(read(dir, '2024-12-02').every((x) => x.status === 'read' && x.text && !x.late));
  assert.deepEqual(r.state.days['2024-12-02'].by, {sh: 1, ln: 1});
});

test('rows that move down the lists between runs are read once', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const shRows = [row('a6', '2024-12-05', 6), row('a5', '2024-12-05', 5), row('a4', '2024-12-04', 4), row('a3', '2024-12-04', 3), row('a2', '2024-12-03', 2), row('a1', '2024-12-02', 1), row('a0', '2024-11-30', 0)];
  const lists = {[SH.url]: shRows, [LN.url]: [row('b1', '2024-11-29', 11)]};
  const {fetcher} = site(lists);
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources, end: '2024-12-05', from: '2024-12-01'};
  const first = await backfill({...opts, search: quiet(fetcher, clock), budgetMs: 6000});
  assert.equal(first.more, true);
  assert.ok(first.days >= 1 && !first.state.done);
  // New warnings on top push every row two places down.
  shRows.unshift(row('n2', '2026-12-11', 8), row('n1', '2026-12-11', 7));
  let r;
  for (let i = 0; i < 10 && !(r?.state.done); i++) r = await backfill({...opts, search: quiet(fetcher, clock), budgetMs: 6000});
  assert.equal(r.state.done, true);
  const all = ['2024-12-05', '2024-12-04', '2024-12-03', '2024-12-02', '2024-12-01'].flatMap((d) => read(dir, d) || []);
  assert.deepEqual(all.map((x) => x.url.match(/(\w+)\.html$/)[1]).sort(), ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
  assert.ok(all.every((x) => !x.late));
});

test('a refusal stops the run and later runs wait a day; a missing article is kept as such', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const lists = {[SH.url]: [row('a2', '2024-12-02', 2), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)], [LN.url]: [row('b1', '2024-11-29', 11)]};
  const s = site(lists, {articles: {a1: 404}});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources, end: '2024-12-02', from: '2024-12-01'};
  let blocked = true;
  const refusing = async (url, init) => (blocked && /article\/2024\/a2/.test(url) ? {status: 403, text: async () => ''} : s.fetcher(url, init));
  const first = await backfill({...opts, search: quiet(refusing, clock)});
  assert.match(first.stopped, /^refused: .*403/);
  assert.equal(first.state.stopped.refused, true);
  assert.equal(waitAfterStop(first.state.stopped), 24 * 3600000);
  blocked = false;
  const waiting = await backfill({...opts, search: quiet(refusing, clock)});
  assert.equal(waiting.waiting, true);
  const again = await backfill({...opts, search: quiet(refusing, clock), retry: true});
  assert.equal(again.state.done, true);
  assert.equal(read(dir, '2024-12-01')[0].status, 'http-404');
  assert.equal(read(dir, '2024-12-02')[0].status, 'read');
  assert.equal(readState(dir).stopped, null);
});

test('a row removed from a list between runs does not make the next row be skipped', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const shRows = [row('a6', '2024-12-05', 6), row('a5', '2024-12-05', 5), row('a4', '2024-12-04', 4), row('a3', '2024-12-04', 3), row('a2', '2024-12-03', 2), row('a1', '2024-12-02', 1), row('a0', '2024-11-30', 0)];
  const lists = {[SH.url]: shRows, [LN.url]: [row('b1', '2024-11-29', 11)]};
  const {fetcher} = site(lists);
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources, end: '2024-12-05', from: '2024-12-01'};
  // Stop right after Shanghai's first page (a6, a5).
  const first = await backfill({...opts, search: quiet(fetcher, clock), budgetMs: 1500});
  assert.equal(first.state.lists.sh.page, 1);
  shRows.splice(0, 1); // a6 is removed: a4 moves up onto page 1
  let r;
  for (let i = 0; i < 10 && !(r?.state.done); i++) r = await backfill({...opts, search: quiet(fetcher, clock), budgetMs: 60000});
  const all = ['2024-12-05', '2024-12-04', '2024-12-03', '2024-12-02', '2024-12-01'].flatMap((d) => read(dir, d) || []);
  assert.deepEqual(all.map((x) => x.url.match(/(\w+)\.html$/)[1]).sort(), ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
  // Listed before it was removed: kept, without its article.
  assert.equal(all.find((x) => x.url.endsWith('/a6.html')).status, 'http-404');
});

const ids = (rows) => rows.map((x) => x.url.match(/(\w+)\.html$/)[1]);
const days = (from, to) => { const out = []; for (let d = to; d >= from; d = new Date(Date.parse(d) - 86400000).toISOString().slice(0, 10)) out.push(d); return out; };

test('a list whose page spans months is read once across runs (no row comes back late)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  // Two rows a page; page 2 spans from 2025-03-29 to 2025-01-10.
  const lists = {[SH.url]: [row('r6', '2025-03-31', 6), row('r5', '2025-03-30', 5), row('r4', '2025-03-29', 4), row('r3', '2025-01-10', 3), row('r2', '2025-01-09', 2), row('r1', '2024-12-01', 1)]};
  const s = site(lists);
  let down = true;
  const fetcher = async (url, init) => (down && url.endsWith('index_3.jhtml') ? {status: 500, text: async () => ''} : s.fetcher(url, init));
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2025-03-31', from: '2024-12-01'};
  // The first run stops on page 3, before r4's day: page 2 ends months before it.
  const first = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.match(first.stopped, /^failed: /);
  assert.equal(first.state.next, '2025-03-29');
  assert.equal(first.state.lists.sh.page, 2);
  down = false;
  let r;
  for (let i = 0; i < 10 && !(r?.state.done); i++) r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.done, true);
  const all = days('2024-12-01', '2025-03-31').flatMap((d) => read(dir, d) || []);
  assert.deepEqual(ids(all).sort(), ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']);
  assert.ok(all.every((x) => !x.late));
});

test('a row listed out of order, after its day was written, goes into the day being written marked late', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const lists = {[SH.url]: [row('a3', '2024-12-04', 3), row('a2', '2024-12-03', 2), row('a1', '2024-12-02', 1), row('b1', '2024-12-01', 4), row('x', '2024-12-04', 9), row('a0', '2024-11-30', 0)]};
  const {fetcher} = site(lists);
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-04', from: '2024-12-01'});
  assert.equal(r.state.done, true);
  assert.deepEqual(ids(read(dir, '2024-12-04')), ['a3']);
  assert.deepEqual(ids(read(dir, '2024-12-03')), ['a2']);
  // Page 3 is read for 2024-12-02, after 2024-12-04 was written.
  const later = read(dir, '2024-12-02');
  assert.deepEqual(ids(later).sort(), ['a1', 'x']);
  assert.equal(later.find((x) => x.url.endsWith('/x.html')).late, true);
  assert.ok(!later.find((x) => x.url.endsWith('/a1.html')).late);
  assert.equal(r.state.days['2024-12-02'].late, 1);
  assert.deepEqual(ids(read(dir, '2024-12-01')), ['b1']);
});

test('a row dated older than the rows below it does not end the reading of its list early', async () => {
  for (const at of [1, 2, 3]) {
    const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
    const rows = [row('a5', '2024-12-05', 5), row('a4', '2024-12-04', 4), row('a3', '2024-12-03', 3), row('a2', '2024-12-02', 2), row('a1', '2024-12-01', 1), row('z', '2024-11-19', 0)];
    rows.splice(at, 0, row('old', '2024-11-20', 9));
    const {fetcher} = site({[SH.url]: rows});
    const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
    const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-05', from: '2024-11-19'});
    assert.equal(r.state.done, true, r.stopped);
    for (const [d, id] of [['2024-12-05', 'a5'], ['2024-12-04', 'a4'], ['2024-12-03', 'a3'], ['2024-12-02', 'a2'], ['2024-12-01', 'a1'], ['2024-11-20', 'old'], ['2024-11-19', 'z']]) {
      assert.deepEqual(ids(read(dir, d)), [id], `old at ${at}, ${d}`);
    }
    assert.ok(days('2024-11-19', '2024-12-05').flatMap((d) => read(dir, d) || []).every((x) => !x.late), `old at ${at}`);
  }
  // Nor a row dated before the floor: the list goes on past it.
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [row('a3', '2024-12-03', 3), row('ancient', '2009-01-01', 9), row('a2', '2024-12-02', 2), row('a1', '2024-12-01', 1), row('z', '2024-11-19', 0)];
  const {fetcher} = site({[SH.url]: rows});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-03', from: '2024-11-19'});
  assert.equal(r.state.done, true, r.stopped);
  assert.deepEqual(['2024-12-03', '2024-12-02', '2024-12-01', '2024-11-19'].map((d) => ids(read(dir, d) || [])), [['a3'], ['a2'], ['a1'], ['z']]);
  // It is kept aside, and a look asked for.
  assert.deepEqual(r.state.skipped.map((x) => [ids([x])[0], x.why]), [['ancient', 'dated before the floor, above rows of the range']]);
  assert.match(r.alert, /^1 list rows set aside/);
});

test('rows dated out of the range, below or above rows of it, are kept aside and asked about, and the list is read to its end', async () => {
  // A row after the end below rows of the range; two rows before the floor
  // filling a page above rows of the range.
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [row('top', '2024-12-09', 8), row('a3', '2024-12-03', 3), row('a2', '2024-12-02', 2), row('future', '2027-01-02', 9), row('x1', '2009-01-01', 5), row('x2', '2009-01-01', 6), row('a1', '2024-12-01', 1), row('z', '2024-11-19', 0), row('end', '2009-01-01', 7)];
  const {fetcher} = site({[SH.url]: rows});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-03', from: '2024-11-19'});
  assert.equal(r.state.done, true, r.stopped);
  assert.deepEqual(['2024-12-03', '2024-12-02', '2024-12-01', '2024-11-19'].map((d) => ids(read(dir, d) || [])), [['a3'], ['a2'], ['a1'], ['z']]);
  // The row above the range at the top, and the row before the floor at the end, are not.
  assert.deepEqual(r.state.skipped.map((x) => ids([x])[0]).sort(), ['future', 'x1', 'x2']);
  assert.match(r.alert, /^3 list rows set aside/);
  assert.deepEqual(r.state.lists.sh.below.map((x) => ids([x])[0]), ['end']);
});

test('a page read again with fewer rows in the list goes back a page, whatever the dates on it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const shRows = [row('r8', '2025-03-31', 8), row('r7', '2025-03-30', 7), row('r6', '2025-03-29', 6), row('r5', '2025-01-20', 5), row('r4', '2025-01-10', 4), row('r3', '2025-01-09', 3), row('odd', '2025-06-01', 9), row('r2', '2024-12-02', 2), row('r1', '2024-12-01', 1)];
  const s = site({[SH.url]: shRows});
  let down = true;
  const fetcher = async (url, init) => (down && url.endsWith('index_3.jhtml') ? {status: 500, text: async () => ''} : s.fetcher(url, init));
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2025-06-01', from: '2024-12-01'};
  await backfill({...opts, search: quiet(fetcher, clock)});
  shRows.splice(0, 3);
  down = false;
  let r;
  for (let i = 0; i < 10 && !(r?.state.done); i++) r = await backfill({...opts, search: quiet(fetcher, clock), retry: true});
  assert.equal(r.state.done, true, r.stopped);
  const all = days('2024-12-01', '2025-06-01').flatMap((d) => read(dir, d) || []);
  for (const id of ['r8', 'r7', 'r6', 'r5', 'r4', 'r3', 'r2', 'r1']) assert.ok(ids(all).includes(id), `${id} missing`);
});

test('a last page that holds other than the count leaves it stops the run', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [row('a3', '2024-12-03', 3), row('a2', '2024-12-02', 2), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0), row('z', '2024-11-29', 9)];
  const s = site({[SH.url]: rows});
  // The list says 3 rows, so page 2 should hold one: it holds two.
  const fetcher = async (url, init) => {
    const res = await s.fetcher(url, init);
    if (!url.endsWith('.jhtml')) return res;
    const body = (await res.text()).replace('pageParam.count = 5', 'pageParam.count = 3');
    return {...res, text: async () => body};
  };
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-03', from: '2024-11-01'});
  assert.match(r.stopped, /sh page 2: 2 rows on page 2 of 2 of a list of 3/);
  assert.equal(r.state.lists.sh.finished, false);
});

const notArticle = {status: 200, body: '<html><head><title>请稍候</title></head><body>正在验证</body></html>'};
for (const [name, answer, status] of [['a redirect elsewhere', {status: 302, location: '/login.jsp'}, 'http-302'], ['a 400', 400, 'http-400'], ['a page that is not an article', notArticle, 'not-article']]) {
  test(`${name} for an article, while the bureau's list still reads, is stored as ${status} and the run goes on`, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
    const lists = {[SH.url]: [row('a2', '2024-12-02', 2), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)]};
    const {fetcher} = site(lists, {articles: {a1: answer}});
    const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
    const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'});
    assert.equal(r.stopped, null);
    assert.equal(r.state.done, true);
    const [kept] = read(dir, '2024-12-01');
    assert.equal(kept.status, status);
    if (status === 'not-article') assert.match(kept.html, /正在验证/);
    if (status === 'http-302') assert.equal(kept.location, 'https://www.msa.gov.cn/login.jsp');
    assert.deepEqual(r.state.days['2024-12-01'].status, {[status]: 1});
  });

  test(`${name} for an article, when the site turns every request away, stops the run as a refusal and stores nothing for that day`, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
    const lists = {[SH.url]: [row('a2', '2024-12-02', 2), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)]};
    const s = site(lists);
    let away = false;
    const turning = async (url, init) => {
      if (/article\/2024\/a1\.html$/.test(url)) away = true;
      if (!away) return s.fetcher(url, init);
      const a = typeof answer === 'number' ? {status: answer} : answer;
      return {status: a.status, headers: {get: (k) => (k === 'location' ? a.location || null : null)}, text: async () => a.body || ''};
    };
    const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
    const r = await backfill({dir, search: quiet(turning, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'});
    assert.match(r.stopped, /^refused: /);
    assert.equal(r.state.stopped.refused, true);
    assert.equal(r.state.next, '2024-12-01');
    assert.equal(read(dir, '2024-12-01'), null);
    assert.equal(read(dir, '2024-12-02')[0].status, 'read');
  });
}

test("an old article link that redirects to its own ID's .jhtml page (as http) is followed and read", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const id = '0123456789abcdef0123456789abcdef';
  const lists = {[SH.url]: [row('a2', '2024-12-02', 2), row(id, '2024-12-01', 1), row('a0', '2024-11-30', 0)]};
  const body = `<html><head><meta name="PubDate" content="2024-12-01 10:00"></head><body><div class="ch_p">作业—沪航警1/24，东海，希各航船注意。</div></body></html>`;
  const {fetcher, calls} = site(lists, {articles: {[id]: {status: 301, location: `http://www.msa.gov.cn/${id}.jhtml`}, [`${id}.jhtml`]: {status: 200, body}}});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'});
  assert.equal(r.stopped, null);
  assert.ok(calls.includes(`https://www.msa.gov.cn/${id}.jhtml`));
  const [kept] = read(dir, '2024-12-01');
  assert.equal(kept.status, 'read');
  assert.ok(kept.url.endsWith(`/${id}.html`));
});

test('the redirect rule follows only same-site article pages', () => {
  const url = 'https://www.msa.gov.cn/html/cnmsa/hxaq/article/2024/0123456789abcdef.html';
  assert.equal(articleRedirect(url, 'http://www.msa.gov.cn/0123456789abcdef.jhtml'), 'https://www.msa.gov.cn/0123456789abcdef.jhtml');
  assert.equal(articleRedirect(url, '/html/cnmsa/hxaq/article/2025/fedcba9876543210.html'), 'https://www.msa.gov.cn/html/cnmsa/hxaq/article/2025/fedcba9876543210.html');
  assert.equal(articleRedirect(url, '/fedcba9876543210.jhtml'), null);
  assert.equal(articleRedirect(url, 'https://evil.example/0123456789abcdef.jhtml'), null);
  assert.equal(articleRedirect(url, '/0123456789abcdef.jhtml?x=1'), null);
  assert.equal(articleRedirect(url, '/login.jsp'), null);
});

test('an article page whose body the parser finds empty is stored as no-body; a parser error as parse-error', async () => {
  const listed = {url: 'https://www.msa.gov.cn/html/cnmsa/hxaq/article/2024/c.html', title: 't', date: '2024-12-06', raw: '2024-12-06'};
  const empty = await articleRow('<html><head><meta name="PubDate" content="2024-12-06 10:00"><meta name="ArticleTitle" content="t"></head><body></body></html>', listed, SH);
  assert.equal(empty.status, 'no-body');
  const bad = await articleRow({}, listed, SH);
  assert.equal(bad.status, 'parse-error');
  assert.ok(bad.error);
});

test('a row without a date is kept aside and the backfill goes on', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const lists = {[SH.url]: [row('a2', '2024-12-02', 2), row('u', '', 7), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)]};
  const {fetcher} = site(lists);
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'});
  assert.equal(r.stopped, null);
  assert.equal(r.state.done, true);
  assert.deepEqual(r.state.skipped.map((x) => x.url.match(/(\w+)\.html$/)[1]), ['u']);
  assert.deepEqual(ids(read(dir, '2024-12-01')), ['a1']);
});

test('after a stop, a chained run sleeps part of the wait and hands on; after MAX_STOPS stops it stays stopped', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const lists = {[SH.url]: [row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)]};
  const s = site(lists);
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  let down = true;
  const failing = async (url, init) => (down && url.includes('index') ? {status: 500, text: async () => ''} : s.fetcher(url, init));
  const opts = {dir, now: () => clock.t, sources: [SH], end: '2024-12-01', from: '2024-12-01', waitMaxMs: 90 * 60000};
  const sleep = async (ms) => { clock.t += ms; };
  const first = await backfill({...opts, sleep, search: quiet(failing, clock)});
  assert.match(first.stopped, /^failed: /);
  assert.equal(first.more, true);
  // 3 h to wait: this run sleeps 90 minutes and hands on.
  const second = await backfill({...opts, sleep, search: quiet(failing, clock)});
  assert.equal(second.slept, 90 * 60000);
  assert.equal(second.waiting, true);
  assert.equal(second.more, true);
  // The next one sleeps the rest and reads again.
  const third = await backfill({...opts, sleep, search: quiet(failing, clock)});
  assert.ok(third.slept > 0 && third.slept <= 90 * 60000);
  assert.equal(third.state.stopped.count, 2);
  const stuck = {...third.state, stopped: {...third.state.stopped, count: MAX_STOPS}};
  (await import('../history/cn-backfill.mjs')).writeState(dir, stuck);
  assert.equal(waitAfterStop(stuck.stopped), Infinity);
  down = false;
  const last = await backfill({...opts, sleep, search: quiet(failing, clock)});
  assert.equal(last.more, false);
  assert.match(last.stopped, /^stopped after 8 stops in a row/);
  const retried = await backfill({...opts, sleep, search: quiet(failing, clock), retry: true});
  assert.equal(retried.state.done, false);
  assert.equal(retried.waiting, true);
});

test('a list that gains rows on top between runs does not bring back a row of a day written long ago', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const shRows = [row('r6', '2025-03-31', 6), row('r5', '2025-03-30', 5), row('r4', '2025-03-29', 4), row('r3', '2025-01-10', 3), row('r2', '2025-01-09', 2), row('r1', '2024-12-01', 1)];
  const s = site({[SH.url]: shRows});
  let down = true;
  const fetcher = async (url, init) => (down && url.endsWith('index_3.jhtml') ? {status: 500, text: async () => ''} : s.fetcher(url, init));
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2025-03-31', from: '2024-12-01'};
  const first = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(first.state.next, '2025-03-29');
  // One new warning on top: r5 moves from page 1 down onto page 2.
  shRows.unshift(row('n1', '2026-12-11', 9));
  down = false;
  let r;
  for (let i = 0; i < 10 && !(r?.state.done); i++) r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.done, true);
  const all = days('2024-12-01', '2025-03-31').flatMap((d) => read(dir, d) || []);
  assert.deepEqual(ids(all).sort(), ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']);
  assert.ok(all.every((x) => !x.late));
});

test('a list page read long ago is read again before the next page, so a removed row does not hide the next one', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const shRows = [row('r6', '2025-03-31', 6), row('r5', '2025-03-30', 5), row('r4', '2025-03-29', 4), row('r3', '2025-01-10', 3), row('r2', '2025-01-09', 2), row('r1', '2024-12-01', 1)];
  const s = site({[SH.url]: shRows});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  let firstPage = 0;
  const fetcher = async (url, init) => {
    // Hours pass between the reads of a sparse list's pages; after page 2
    // is first read, r6 is removed and r2 moves up onto page 2.
    clock.t += 3600000;
    const res = await s.fetcher(url, init);
    if (url.endsWith('index_2.jhtml') && ++firstPage === 1) shRows.splice(0, 1);
    return res;
  };
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2025-03-31', from: '2024-12-01', budgetMs: 1e9});
  assert.equal(r.state.done, true);
  assert.ok(firstPage >= 2);
  const all = days('2024-12-01', '2025-03-31').flatMap((d) => read(dir, d) || []);
  assert.deepEqual(ids(all).sort(), ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']);
});

test('a 412 for an article is a refusal', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const lists = {[SH.url]: [row('a2', '2024-12-02', 2), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)]};
  const {fetcher} = site(lists, {articles: {a1: 412}});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'});
  assert.match(r.stopped, /^refused: .*412/);
  assert.equal(read(dir, '2024-12-01'), null);
});

test('a redirect is recorded without its query', async () => {
  const {safeLocation} = await import('../history/cn-backfill.mjs');
  assert.equal(safeLocation('https://www.msa.gov.cn/a.html', '/check?token=abc'), 'https://www.msa.gov.cn/check (query omitted)');
  assert.equal(safeLocation('https://www.msa.gov.cn/a.html', 'https://x.example/%E4%BD%A0'), 'https://x.example/[path omitted]');
});

test('unread articles stop the backfill across runs and days, wait, and stay stopped when it goes on', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  // 15 articles a day for 20 days; from 2024-12-15 down, 7 in 10 have no body.
  const rows = [];
  for (let d = 20; d >= 1; d--) for (let i = 0; i < 15; i++) rows.push(row(`d${d}x${i}`, `2024-12-${String(d).padStart(2, '0')}`, i));
  rows.push(row('old', '2024-11-30', 0));
  const empty = (date) => ({status: 200, body: `<html><head><meta name="PubDate" content="${date} 10:00"></head><body></body></html>`});
  const articles = Object.fromEntries(rows.filter((r) => r.date <= '2024-12-15' && Number(r.id.split('x')[1]) % 10 < 7).map((r) => [r.id, empty(r.date)]));
  const {fetcher} = site({[SH.url]: rows}, {limit: 20, articles});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const sleep = async (ms) => { clock.t += ms; };
  const opts = {dir, now: () => clock.t, sleep, sources: [SH], end: '2024-12-20', from: '2024-12-01', waitMaxMs: 90 * 60000};
  const first = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.match(first.stopped, /^failed: 20 of the last \d+ articles were not read/);
  assert.equal(first.state.stopped.retryNow, false);
  assert.equal(first.state.stopped.unread, true);
  assert.ok(first.days >= 5);
  let r = first, runs = 1, held = 0;
  // The chain hands over until the second stop at one place; the scheduled
  // runs, three hours apart, go on from there and say why.
  while (waitAfterStop(r.state.stopped) !== Infinity && runs < 400) {
    if (!r.more) {
      assert.match(r.alert, /^waits for a person \(stop \d\): failed: 20 of the last/);
      held++; clock.t += 3 * 3600000;
    }
    r = await backfill({...opts, search: quiet(fetcher, clock)}); runs++;
    if (r.state.stopped?.person) assert.equal(r.more, false, 'handed over while waiting for a person');
  }
  assert.ok(held > 0);
  assert.equal(r.more, false);
  assert.match(r.alert, /^stopped after 8 stops in a row/);
  assert.equal(r.state.done, false);
  assert.equal(r.state.stopped.count, MAX_STOPS);
  assert.equal(waitAfterStop(r.state.stopped), Infinity);
  const after = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.match(after.stopped, /^stopped after 8 stops in a row/);
  // The unread rows written before each stop stay few.
  const written = days('2024-12-01', '2024-12-20').flatMap((d) => read(dir, d) || []);
  assert.ok(written.filter((x) => x.status !== 'read').length < 8 * 20);
});

test('when more than a page of rows is removed above the last page read, the list is read back to a known row', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const shRows = [row('r8', '2025-03-31', 8), row('r7', '2025-03-30', 7), row('r6', '2025-03-29', 6), row('r5', '2025-01-20', 5), row('r4', '2025-01-10', 4), row('r3', '2025-01-09', 3), row('r2', '2024-12-02', 2), row('r1', '2024-12-01', 1)];
  const s = site({[SH.url]: shRows});
  let down = true;
  const fetcher = async (url, init) => (down && url.endsWith('index_3.jhtml') ? {status: 500, text: async () => ''} : s.fetcher(url, init));
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2025-03-31', from: '2024-12-01'};
  const first = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(first.state.lists.sh.page, 2);
  shRows.splice(0, 3); // r8, r7 and r6 removed: r4 moves up onto page 1
  down = false;
  let r;
  for (let i = 0; i < 10 && !(r?.state.done); i++) r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.done, true);
  const all = days('2024-12-01', '2025-03-31').flatMap((d) => (read(dir, d) || []).map((x) => ({...x, day: d})));
  assert.deepEqual(ids(all).sort(), ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8']);
  // Each row in the file of its own day.
  assert.ok(all.every((x) => !x.late && x.listDate === x.day), JSON.stringify(all.map((x) => [ids([x])[0], x.day, x.listDate, x.late])));
});

test('when the removed rows reach past the start of the range, the rows moved up are still read', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const shRows = [row('r8', '2025-03-31', 8), row('r7', '2025-03-30', 7), row('r6', '2025-03-29', 6), row('r5', '2025-01-20', 5), row('r4', '2025-01-10', 4), row('r3', '2024-11-20', 3), row('r2', '2024-11-19', 2), row('r1', '2024-11-18', 1)];
  const s = site({[SH.url]: shRows});
  let down = true;
  const fetcher = async (url, init) => (down && url.endsWith('index_3.jhtml') ? {status: 500, text: async () => ''} : s.fetcher(url, init));
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2025-03-31', from: '2024-12-01'};
  await backfill({...opts, search: quiet(fetcher, clock)});
  shRows.splice(0, 3);
  down = false;
  let r;
  for (let i = 0; i < 10 && !(r?.state.done); i++) r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.done, true);
  const all = days('2024-12-01', '2025-03-31').flatMap((d) => (read(dir, d) || []).map((x) => ({...x, day: d})));
  assert.deepEqual(ids(all).sort(), ['r4', 'r5', 'r6', 'r7', 'r8']);
  assert.ok(all.every((x) => !x.late && x.listDate === x.day));
});

test('more than a hundred rows added on top while stopped do not send the list back or bring rows back', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  // One list, 5 rows a day, 20 a page, from 2025-03-31 down to 2024-12-01.
  const shRows = [];
  for (const d of days('2024-12-01', '2025-03-31')) for (let i = 0; i < 5; i++) shRows.push(row(`k${d.replaceAll('-', '')}x${i}`, d, i));
  shRows.push(row('old', '2024-11-30', 0));
  const s = site({[SH.url]: shRows}, {limit: 20});
  let down = true;
  const fetcher = async (url, init) => (down && url.endsWith('index_15.jhtml') ? {status: 500, text: async () => ''} : s.fetcher(url, init));
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2025-03-31', from: '2024-12-01'};
  const first = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(first.state.lists.sh.page, 14);
  for (let i = 0; i < 120; i++) shRows.unshift(row(`new${i}`, '2026-12-11', i));
  down = false;
  const {calls} = s;
  const before = calls.length;
  let r;
  for (let i = 0; i < 10 && !(r?.state.done); i++) r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.done, true);
  const all = days('2024-12-01', '2025-03-31').flatMap((d) => (read(dir, d) || []).map((x) => ({...x, day: d})));
  assert.equal(all.length, shRows.length - 120 - 1);
  assert.equal(new Set(all.map((x) => x.url)).size, all.length);
  assert.ok(all.every((x) => !x.late && x.listDate === x.day));
  assert.ok(!calls.slice(before).some((u) => /index(_[1-9]|_1[0-3])?\.jhtml$/.test(u)));
});

test('articles of a day cut short are counted once when the day is read again', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = Array.from({length: 13}, (_, i) => row(`e${i}`, '2024-12-02', i)).concat([row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)]);
  const empty = {status: 200, body: '<html><head><meta name="PubDate" content="2024-12-02 10:00"></head><body></body></html>'};
  const s = site({[SH.url]: rows}, {limit: 40, articles: Object.fromEntries(rows.slice(0, 12).map((r) => [r.id, empty]))});
  let down = true;
  const fetcher = async (url, init) => (down && url.endsWith('/e12.html') ? {status: 500, text: async () => ''} : s.fetcher(url, init));
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
  const first = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.match(first.stopped, /^failed: .*500/);
  assert.equal(first.state.unread.window, '');
  down = false;
  const again = await backfill({...opts, search: quiet(fetcher, clock), retry: true});
  assert.equal(again.stopped, null);
  assert.equal(again.state.done, true);
  assert.equal(again.state.unread.window, 'xxxxxxxxxxxxrr');
});

test('rows removed above, where the rows moved up share the oldest day read, are still read on their day', async () => {
  // Also with a row dated weeks older than the rows around it on page 1.
  for (const [removed, mis] of [21, 25, 30, 39].flatMap((n) => [[n, false], [n, true]])) {
    const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
    // Seven rows a day, 20 a page.
    const shRows = [];
    for (const d of days('2025-01-01', '2025-01-31')) for (let i = 0; i < 7; i++) shRows.push(row(`k${d.replaceAll('-', '')}x${i}`, d, i));
    shRows.push(row('old', '2024-12-30', 0));
    if (mis) shRows.splice(3, 0, row('mis', '2025-01-02', 99));
    const s = site({[SH.url]: shRows}, {limit: 20});
    let down = true;
    const fetcher = async (url, init) => (down && url.endsWith('index_5.jhtml') ? {status: 500, text: async () => ''} : s.fetcher(url, init));
    const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
    const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2025-01-31', from: '2025-01-01'};
    const first = await backfill({...opts, search: quiet(fetcher, clock)});
    assert.equal(first.state.lists.sh.page, 4);
    const gone = shRows.splice(0, removed);
    down = false;
    let r;
    for (let i = 0; i < 10 && !(r?.state.done); i++) r = await backfill({...opts, search: quiet(fetcher, clock)});
    assert.equal(r.state.done, true);
    const all = days('2025-01-01', '2025-01-31').flatMap((d) => (read(dir, d) || []).map((x) => ({...x, day: d})));
    const want = shRows.filter((x) => x.id !== 'old').length + gone.filter((g) => all.some((x) => x.url.endsWith(`/${g.id}.html`))).length;
    assert.equal(all.length, want, `removed ${removed}${mis ? ', mis' : ''}`);
    for (const x of shRows.filter((x) => x.id !== 'old')) assert.ok(all.some((y) => y.url.endsWith(`/${x.id}.html`)), `removed ${removed}${mis ? ', mis' : ''}: ${x.id} missing`);
    assert.equal(new Set(all.map((x) => x.url)).size, all.length);
    assert.ok(all.every((x) => !x.late && x.listDate === x.day), `removed ${removed}`);
  }
});

test('the backfill ends once every list is read to its end and every row written', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const lists = {[SH.url]: [row('a2', '2024-12-02', 2), row('a1', '2024-11-20', 1)], [LN.url]: [row('b1', '2024-12-01', 11)]};
  const {fetcher} = site(lists);
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources, end: '2024-12-02', from: '2010-01-01'});
  assert.equal(r.stopped, null);
  assert.equal(r.state.done, true);
  assert.equal(r.more, false);
  assert.deepEqual(ids(read(dir, '2024-11-20')), ['a1']);
  assert.equal(r.state.next, '2024-11-19');
  assert.equal(Object.keys(r.state.days).length, 13);
});

test('a list that grows shorter than the page last read is read back to a known row, not ended', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  // Seven rows a day, 20 a page, 40 days: 14 pages and one more row.
  const shRows = [];
  for (const d of days('2025-01-01', '2025-02-09')) for (let i = 0; i < 7; i++) shRows.push(row(`k${d.replaceAll('-', '')}x${i}`, d, i));
  shRows.push(row('old', '2024-12-30', 0));
  const s = site({[SH.url]: shRows}, {limit: 20});
  let down = true;
  const fetcher = async (url, init) => (down && url.endsWith('index_12.jhtml') ? {status: 500, text: async () => ''} : s.fetcher(url, init));
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2025-02-09', from: '2025-01-01'};
  const first = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(first.state.lists.sh.page, 11);
  const gone = shRows.splice(0, 100); // 181 rows left: 10 pages, fewer than the 11 read
  down = false;
  let r;
  for (let i = 0; i < 10 && !(r?.state.done); i++) r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.done, true);
  const all = days('2025-01-01', '2025-02-09').flatMap((d) => (read(dir, d) || []).map((x) => ({...x, day: d})));
  for (const x of shRows.filter((x) => x.id !== 'old')) assert.ok(all.some((y) => y.url.endsWith(`/${x.id}.html`)), `${x.id} missing`);
  assert.equal(all.length, shRows.length - 1 + gone.filter((g) => all.some((x) => x.url.endsWith(`/${g.id}.html`))).length);
  assert.equal(new Set(all.map((x) => x.url)).size, all.length);
  assert.ok(all.every((x) => !x.late && x.listDate === x.day));
});

test('rows removed above while the list is being read, within minutes, do not hide the rows that move up', async () => {
  for (const removed of [1, 5, 20, 45]) {
    const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
    const shRows = [];
    for (const d of days('2025-01-01', '2025-01-20')) for (let i = 0; i < 7; i++) shRows.push(row(`k${d.replaceAll('-', '')}x${i}`, d, i));
    shRows.push(row('old', '2024-12-30', 0));
    // Rows taken off the list keep their articles.
    const kept = Object.fromEntries(shRows.map((r) => [r.id, {status: 200, body: `<html><head><meta name="PubDate" content="${r.date} 10:00"></head><body><div class="ch_p">${r.title}，东海，希各航船注意。</div></body></html>`}]));
    const s = site({[SH.url]: shRows}, {limit: 20, articles: kept});
    let gone = [];
    const fetcher = async (url, init) => {
      const res = await s.fetcher(url, init);
      // Rows on top are taken off the list just after page 3 is read.
      if (url.endsWith('index_3.jhtml') && !gone.length) gone = shRows.splice(0, removed);
      return res;
    };
    const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
    const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2025-01-20', from: '2025-01-01'});
    assert.equal(r.state.done, true, `removed ${removed}: ${r.stopped}`);
    const all = days('2025-01-01', '2025-01-20').flatMap((d) => (read(dir, d) || []).map((x) => ({...x, day: d})));
    for (const x of shRows.filter((x) => x.id !== 'old')) assert.ok(all.some((y) => y.url.endsWith(`/${x.id}.html`)), `removed ${removed}: ${x.id} missing`);
    assert.equal(new Set(all.map((x) => x.url)).size, all.length);
    assert.ok(all.every((x) => !x.late && x.listDate === x.day), `removed ${removed}`);
  }
});

// Seven rows a day, 20 a page, from `to` back to `from`, and one older row.
const week = (from, to) => {
  const out = [];
  for (const d of days(from, to)) for (let i = 0; i < 7; i++) out.push(row(`k${d.replaceAll('-', '')}x${i}`, d, i));
  out.push(row('old', addDay(from, -1), 0));
  return out;
};
const addDay = (d, n) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);

test('a page that keeps giving a smaller count than the page before stops the run instead of being read again and again', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const s = site({[SH.url]: week('2025-01-01', '2025-02-09')}, {limit: 20});
  const fetcher = async (url, init) => {
    const res = await s.fetcher(url, init);
    const m = url.match(/index_(\d+)\.jhtml$/);
    if (m && Number(m[1]) >= 6) { const body = (await res.text()).replace(/pageParam\.count = (\d+)/, (_, c) => `pageParam.count = ${Number(c) - 1}`); return {...res, text: async () => body}; }
    return res;
  };
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2025-02-09', from: '2025-01-01', budgetMs: 3 * 3600000});
  assert.match(r.stopped, /^failed: sh: page 6 kept saying fewer rows/);
  assert.ok(s.calls.filter((u) => u.endsWith('index_6.jhtml')).length <= MAX_BACK + 1);
});

test('one empty answer deep in a list stops the run; it does not send the list back to its first page', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const shRows = week('2024-10-01', '2025-02-09');
  const s = site({[SH.url]: shRows}, {limit: 20});
  let glitch = true;
  const fetcher = async (url, init) => {
    if (glitch && url.endsWith('index_31.jhtml')) {
      glitch = false;
      return {status: 200, headers: {get: () => null}, text: async () => '<html><head><script>var pageParam = {}; pageParam.curr = 31; pageParam.count = 0; pageParam.limit = 20;</script></head><body><ul class="list"></ul></body></html>'};
    }
    return s.fetcher(url, init);
  };
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2025-02-09', from: '2024-10-01'};
  const first = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.match(first.stopped, /^failed: sh page 31: the list now says 0 rows/);
  let r;
  for (let i = 0; i < 5 && !(r?.state.done); i++) r = await backfill({...opts, search: quiet(fetcher, clock), retry: true});
  assert.equal(r.state.done, true);
  const all = days('2024-10-01', '2025-02-09').flatMap((d) => (read(dir, d) || []).map((x) => ({...x, day: d})));
  assert.equal(all.length, shRows.length - 1);
  assert.equal(new Set(all.map((x) => x.url)).size, all.length);
  assert.equal(all.filter((x) => x.late).length, 0);
});

test('a static list that answers 404 past its new last page is read back as one that grew shorter', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const shRows = week('2025-01-01', '2025-02-09');
  const s = site({[SH.url]: shRows}, {limit: 20});
  let down = true;
  const fetcher = async (url, init) => {
    if (down && url.endsWith('index_12.jhtml')) return {status: 500, text: async () => ''};
    const m = url.match(/index_(\d+)\.jhtml$/);
    if (m && Number(m[1]) > Math.ceil(shRows.length / 20)) return {status: 404, headers: {get: () => null}, text: async () => 'not found'};
    return s.fetcher(url, init);
  };
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2025-02-09', from: '2025-01-01'};
  await backfill({...opts, search: quiet(fetcher, clock)});
  const gone = shRows.splice(0, 100);
  down = false;
  let r;
  for (let i = 0; i < 10 && !(r?.state.done); i++) r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.done, true);
  const all = days('2025-01-01', '2025-02-09').flatMap((d) => (read(dir, d) || []).map((x) => ({...x, day: d})));
  for (const x of shRows.filter((x) => x.id !== 'old')) assert.ok(all.some((y) => y.url.endsWith(`/${x.id}.html`)), `${x.id} missing`);
  assert.equal(all.length, shRows.length - 1 + gone.filter((g) => all.some((x) => x.url.endsWith(`/${g.id}.html`))).length);
  assert.ok(all.every((x) => !x.late && x.listDate === x.day));
});

test('a run out of time while reading the articles of a day leaves the day to the next run', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = Array.from({length: 30}, (_, i) => row(`d${i}`, '2024-12-02', i)).concat([row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)]);
  const {fetcher} = site({[SH.url]: rows}, {limit: 40});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
  // Robots, the list page and ten articles.
  const first = await backfill({...opts, search: quiet(fetcher, clock), budgetMs: 12000});
  assert.equal(first.more, true);
  assert.equal(first.days, 0);
  assert.equal(read(dir, '2024-12-02'), null);
  const r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.done, true);
  assert.equal(read(dir, '2024-12-02').length, 30);
});

test('more rows than LATE_LIMIT turning up after their day was written stop the run before the day is written', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [row('a3', '2024-12-03', 3), row('a2', '2024-12-02', 2), row('a1', '2024-12-01', 1), row('b0', '2024-12-01', 7)]
    .concat(Array.from({length: LATE_LIMIT + 1}, (_, i) => row(`x${i}`, '2024-12-03', i)))
    .concat([row('a0', '2024-11-30', 0)]);
  const {fetcher, calls} = site({[SH.url]: rows}, {limit: 2});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-03', from: '2024-12-01'});
  assert.match(r.stopped, /^failed: 51 rows of 2024-12-01 came after their own day was written \(sh 51; 2024-12-03 to 2024-12-03\)/);
  // Only a person can end it: said at once.
  assert.equal(r.state.stopped.person, true);
  assert.match(r.alert, /^waits for a person/);
  // Stopped before reading any article of that day.
  assert.ok(!calls.some((u) => /\/(x\d+|a1)\.html$/.test(u)));
  assert.deepEqual(ids(read(dir, '2024-12-03')), ['a3']);
  assert.deepEqual(ids(read(dir, '2024-12-02')), ['a2']);
  assert.equal(read(dir, '2024-12-01'), null);
});

test('the rows of the list template on a page are counted, none without the template', () => {
  const html = fixture('sh-list-115.html');
  assert.equal(listTemplateRows(html), 20);
  assert.equal(listTemplateRows(html.replace(/main_list_li/g, 'x')), 0);
});

const bare = (html) => html.replace(/航警|航通|航行警告|航行通告|IN[ -]FORCE|TOWING|MILITARY|CANCEL/gi, '作业').replace(/\b(CN|CE|CS|TJ|LN|HB|SD|LYG|JS|SH|ZJ|FJ|GD|SZ|GX|HN)(\s*\d+\s*)\//gi, '$1$2-');
const firstRow = (html, change) => html.replace(/<li class="common_list main_list_li">[\s\S]*?<\/li>/, change);

test("a list page whose titles have no warning words is read by the collector's parser, rows marked by the site's template", () => {
  const html = fixture('sh-list-115.html');
  const plain = listRows(html, SH.url);
  const rows = listRows(bare(html), SH.url);
  assert.equal(rows.length, 20);
  assert.deepEqual(rows.map((r) => [r.url, r.date, r.raw, r.title]), plain.map((r) => [r.url, r.date, r.raw, bare(r.title)]));
  // A row with a time, a mark in its link or another class on its name reads as the parser reads it.
  const timed = listRows(firstRow(bare(html), (li) => li.replace(/(\d{4}-\d{2}-\d{2})(\s*<\/span>)/, '$1 10:20$2')), SH.url);
  assert.equal(timed.length, 20);
  assert.equal(timed[0].date, '2024-12-06');
  assert.equal(timed[1].url, plain[1].url);
  assert.equal(listRows(firstRow(bare(html), (li) => li.replace('<span class="name">', '<i class="new"></i><span class="name ellipsis">')), SH.url).length, 20);
  // No template rows, or two lists that both qualify: the parser's own error.
  assert.throws(() => listRows(bare(html).replace(/main_list_li/g, 'x'), SH.url), /container is missing/);
  const crumb = '<ul class="crumbs"><li><a href="/html/cnmsa/hxaq/article/2024/0123456789abcdef.html">沪航警1/24</a> 2024-12-01</li>';
  assert.throws(() => listRows(html.replace('<ul class="crumbs">', crumb), SH.url), /ambiguous/);
  // Another list that qualifies while the template's rows do not: not taken for the list.
  assert.throws(() => listRows(bare(html).replace('<ul class="crumbs">', crumb), SH.url), /20 rows in the list template, 1 read by the parser/);
});

test(`an article that fails in ${FAIL_RUNS} runs while the list reads is stored as unreachable and the backfill goes on`, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [row('a2', '2024-12-02', 2), row('bad', '2024-12-02', 9), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
  const s = site({[SH.url]: rows}, {articles: {bad: 503}});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
  const bad = 'https://www.msa.gov.cn/html/cnmsa/hxaq/article/2024/bad.html';
  for (let i = 1; i < FAIL_RUNS; i++) {
    const r = await backfill({...opts, search: quiet(s.fetcher, clock), retry: true});
    assert.match(r.stopped, /^failed: .*bad\.html answered 503/);
    assert.equal(r.state.failing[bad].runs, i);
    assert.equal(read(dir, '2024-12-02'), null);
    clock.t += 13 * 3600000;
  }
  const r = await backfill({...opts, search: quiet(s.fetcher, clock), retry: true});
  assert.equal(r.stopped, null);
  assert.equal(r.state.done, true);
  const day = read(dir, '2024-12-02');
  assert.deepEqual(day.map((x) => [ids([x])[0], x.status]), [['a2', 'read'], ['bad', 'unreachable']]);
  assert.deepEqual(r.state.failing, {});
});

test('an article failing in many runs within a day is not stored as unreachable yet', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [row('a2', '2024-12-02', 2), row('bad', '2024-12-02', 9), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
  const s = site({[SH.url]: rows}, {articles: {bad: 503}});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
  let r;
  for (let i = 0; i < FAIL_RUNS + 3; i++) {
    r = await backfill({...opts, search: quiet(s.fetcher, clock), retry: true});
    clock.t += 3 * 3600000;
  }
  assert.match(r.stopped, /^failed: .*bad\.html answered 503/);
  assert.equal(read(dir, '2024-12-02'), null);
});

test('articles that all fail while the lists read are not stored as unreachable, and the backfill stops for good', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [];
  for (let d = 2; d >= 1; d--) for (let k = 0; k < 4; k++) rows.push(row(`a${d}${k}`, `2024-12-0${d}`, d * 10 + k));
  rows.push(row('old', '2024-11-30', 0));
  const down = Object.fromEntries(rows.map((x) => [x.id, 503]));
  const s = site({[SH.url]: rows}, {limit: 20, articles: down});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
  // Also after one article was read once: the article read last is read again and fails too.
  const first = site({[SH.url]: rows}, {limit: 20, articles: {...down, a20: undefined}});
  let r = await backfill({...opts, search: quiet(first.fetcher, clock)});
  assert.equal(r.state.lastRead.url.endsWith('/a20.html'), true);
  for (let i = 0; i < 40; i++) {
    if (waitAfterStop(r.state.stopped) === Infinity) break;
    clock.t += waitAfterStop(r.state.stopped) + 60000;
    r = await backfill({...opts, search: quiet(s.fetcher, clock)});
  }
  const stored = ['2024-12-02', '2024-12-01'].flatMap((d) => read(dir, d) || []).filter((x) => x.status === 'unreachable');
  assert.deepEqual(stored, []);
  assert.ok(r.state.stopped?.count >= MAX_STOPS, JSON.stringify(r.state.stopped));
});

test('an outage of every article over several days leaves no unreachable row once it ends', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [];
  for (let d = 2; d >= 1; d--) for (let k = 0; k < 4; k++) rows.push(row(`a${d}${k}`, `2024-12-0${d}`, d * 10 + k));
  rows.push(row('old', '2024-11-30', 0));
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const start = clock.t, until = clock.t + 100 * 3600000;
  const outage = () => (clock.t < until ? 503 : undefined);
  const during = [];
  const s = site({[SH.url]: rows}, {limit: 20, articles: Object.fromEntries(rows.map((x) => [x.id, outage]))});
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
  let r;
  for (let i = 0; i < 40 && !(r?.state.done); i++) {
    if (clock.t < until) during.push(clock.t - start);
    r = await backfill({...opts, search: quiet(s.fetcher, clock)});
    clock.t += Math.max(waitAfterStop(r.state.stopped), 60000);
  }
  assert.equal(r.state.done, true, r.state.stopped);
  // Runs came while the outage was a day and more old, past FAIL_RUNS.
  assert.ok(during.filter((t) => t >= 24 * 3600000).length >= 1 && during.length >= FAIL_RUNS, String(during));
  const notRead = ['2024-12-02', '2024-12-01'].flatMap((d) => read(dir, d) || []).filter((x) => x.status !== 'read');
  assert.deepEqual(notRead, []);
});

test('articles that answer 404 all at once stop the backfill like other unread articles', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [];
  for (let d = 5; d >= 1; d--) for (let i = 0; i < 15; i++) rows.push(row(`d${d}x${i}`, `2024-12-0${d}`, i));
  rows.push(row('old', '2024-11-30', 0));
  const {fetcher} = site({[SH.url]: rows}, {limit: 20, articles: Object.fromEntries(rows.map((r) => [r.id, 404]))});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-05', from: '2024-12-01'});
  assert.match(r.stopped, /^failed: 20 of the last \d+ articles were not read/);
  assert.equal(r.state.stopped.unread, true);
});

test('a refusal while checking that the list still reads stops as a refusal, not as an unreachable article', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [row('a2', '2024-12-02', 2), row('bad', '2024-12-02', 9), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
  const s = site({[SH.url]: rows}, {articles: {bad: 503}});
  const fetcher = s.fetcher;
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
  for (let i = 1; i < FAIL_RUNS; i++) {
    await backfill({...opts, search: quiet(fetcher, clock), retry: true});
    clock.t += 13 * 3600000;
  }
  // Once the article has failed again, the check of the list meets a refusal.
  let failed = false;
  const once = async (url, init) => {
    if (url.endsWith('/bad.html')) failed = true;
    if (failed && url.endsWith('.jhtml')) return {status: 403, headers: {get: () => null}, text: async () => ''};
    return s.fetcher(url, init);
  };
  const r = await backfill({...opts, search: quiet(once, clock), retry: true});
  assert.match(r.stopped, /^refused: /);
  assert.equal(read(dir, '2024-12-02'), null);
});

// A day with one article that keeps failing, its run counts and the fetcher.
function failingDay(extra = {}) {
  const rows = [row('a2', '2024-12-02', 2), row('bad', '2024-12-02', 9), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
  const s = site({[SH.url]: rows}, {articles: {bad: 503, ...extra}});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir: mkdtempSync(path.join(tmpdir(), 'cn-')), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
  return {s, clock, opts};
}

test('a refusal when the last article read is read again stops as a refusal', async () => {
  let last = false;
  const {s, clock, opts} = failingDay({a2: () => (last ? 403 : undefined)});
  for (let i = 1; i < FAIL_RUNS; i++) {
    await backfill({...opts, search: quiet(s.fetcher, clock), retry: true});
    clock.t += 13 * 3600000;
  }
  // In the last run a2 reads, then the check of a2 meets a refusal.
  let seen = 0;
  const fetcher = async (url, init) => {
    if (url.endsWith('/a2.html') && ++seen === 2) last = true;
    return s.fetcher(url, init);
  };
  const r = await backfill({...opts, search: quiet(fetcher, clock), retry: true});
  assert.match(r.stopped, /^refused: /);
  assert.equal(read(opts.dir, '2024-12-02'), null);
});

test('with no article read yet, or the last one no longer an article, a failing article is not stored as unreachable', async () => {
  // No article read: the day has only the failing one.
  {
    const rows = [row('bad', '2024-12-02', 9), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
    const s = site({[SH.url]: rows}, {articles: {bad: 503}});
    const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
    const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
    let r;
    for (let i = 0; i < FAIL_RUNS + 3; i++) {
      r = await backfill({dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01', search: quiet(s.fetcher, clock), retry: true});
      clock.t += 13 * 3600000;
    }
    assert.equal(r.state.lastRead, undefined);
    assert.match(r.stopped, /bad\.html answered 503/);
    assert.equal(read(dir, '2024-12-02'), null);
  }
  // The last article read now answers a page that is not an article.
  {
    let broken = false;
    const {s, clock, opts} = failingDay({a2: () => (broken ? {status: 200, body: '<html><body>维护中</body></html>'} : undefined)});
    for (let i = 1; i < FAIL_RUNS; i++) {
      await backfill({...opts, search: quiet(s.fetcher, clock), retry: true});
      clock.t += 13 * 3600000;
    }
    broken = true;
    const r = await backfill({...opts, search: quiet(s.fetcher, clock), retry: true});
    assert.match(r.stopped, /bad\.html answered 503/);
    assert.equal(read(opts.dir, '2024-12-02'), null);
  }
});

test('failing articles of one day count their runs together', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const bad = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8'];
  // Each failing article between two that read, the first one first.
  const rows = [...bad.flatMap((b, i) => [row(b, '2024-12-02', 10 + i), row(`ok${i}`, '2024-12-02', 30 + i)]), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
  const s = site({[SH.url]: rows}, {limit: 20, articles: Object.fromEntries(bad.map((b) => [b, 503]))});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const start = clock.t;
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
  let r;
  for (let i = 0; i < 40 && !(r?.state.done); i++) {
    r = await backfill({...opts, search: quiet(s.fetcher, clock)});
    if (waitAfterStop(r.state.stopped) === Infinity) break;
    clock.t += Math.max(waitAfterStop(r.state.stopped), 60000);
  }
  assert.equal(r.state.done, true, r.stopped);
  assert.ok(clock.t - start < 60 * 3600000, `${(clock.t - start) / 3600000} hours`);
  assert.equal(read(dir, '2024-12-02').filter((x) => x.status === 'unreachable').length, bad.length);
});

test('a day whose articles the site really removed stops the backfill until a person lets the day pass', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push(row(`n${i}`, '2024-12-03', i));
  for (let i = 0; i < 22; i++) rows.push(row(`g${i}`, '2024-12-02', 20 + i));
  for (let i = 0; i < 10; i++) rows.push(row(`o${i}`, '2024-12-01', 50 + i));
  rows.push(row('old', '2024-11-30', 0));
  const {fetcher} = site({[SH.url]: rows}, {limit: 20, articles: Object.fromEntries(rows.filter((x) => x.id.startsWith('g')).map((x) => [x.id, 404]))});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-03', from: '2024-12-01'};
  let r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.match(r.stopped, /^failed: 20 of the last 30 articles were not read/);
  assert.equal(read(dir, '2024-12-02'), null);
  // The same again after the wait: the window keeps the days written.
  r = await backfill({...opts, search: quiet(fetcher, clock), retry: true});
  assert.match(r.stopped, /^failed: 20 of the last 30 articles were not read/);
  // A person looks, finds the articles gone from the site, and lets the day pass.
  const state = readState(dir);
  state.unread.passDay = '2024-12-02';
  state.unread.stops = 0;
  state.stopped = null;
  (await import('../history/cn-backfill.mjs')).writeState(dir, state);
  r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.done, true, r.stopped);
  assert.equal(read(dir, '2024-12-02').filter((x) => x.status === 'http-404').length, 22);
  assert.equal(r.state.unread.passDay, undefined);
});

test('a day of articles without bodies goes past once a person lets it pass, and a wrong day to pass stops', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push(row(`n${i}`, '2024-12-03', i));
  for (let i = 0; i < 22; i++) rows.push(row(`e${i}`, '2024-12-02', 20 + i));
  rows.push(row('o1', '2024-12-01', 50), row('old', '2024-11-30', 0));
  const empty = {status: 200, body: '<html><head><meta name="PubDate" content="2024-12-02 10:00"></head><body></body></html>'};
  const {fetcher} = site({[SH.url]: rows}, {limit: 20, articles: Object.fromEntries(rows.filter((x) => x.id.startsWith('e')).map((x) => [x.id, empty]))});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-03', from: '2024-12-01'};
  let r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.match(r.stopped, /day 2024-12-02, at .*no-body/);
  const write = async (change) => {
    const state = readState(dir);
    change(state);
    state.stopped = null;
    (await import('../history/cn-backfill.mjs')).writeState(dir, state);
  };
  // A day already written, or not a day: a stop that says so.
  for (const bad of ['2024-12-03', '2024-12-01', '12/02']) {
    await write((st) => { st.unread.passDay = bad; });
    r = await backfill({...opts, search: quiet(fetcher, clock)});
    assert.match(r.stopped, /unread\.passDay is/);
  }
  await write((st) => { st.unread.passDay = '2024-12-02'; st.unread.stops = 0; });
  r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.done, true, r.stopped);
  assert.equal(read(dir, '2024-12-02').filter((x) => x.status === 'no-body').length, 22);
});

test('articles of one day stored as unreachable count as unread: the backfill stops until a person lets the day pass', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push(row(`n${i}`, '2024-12-03', i));
  // 22 articles of an old day that answer 503 for good, between articles that read.
  const bad = Array.from({length: 22}, (_, i) => `b${i}`);
  for (const [i, b] of bad.entries()) rows.push(row(b, '2024-12-02', 20 + i), row(`ok${i}`, '2024-12-02', 60 + i));
  rows.push(row('o1', '2024-12-01', 99), row('old', '2024-11-30', 0));
  const s = site({[SH.url]: rows}, {limit: 20, articles: Object.fromEntries(bad.map((b) => [b, 503]))});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-03', from: '2024-12-01'};
  let r;
  for (let i = 0; i < 40; i++) {
    r = await backfill({...opts, search: quiet(s.fetcher, clock)});
    if (r.state.stopped?.unread || waitAfterStop(r.state.stopped) === Infinity) break;
    clock.t += Math.max(waitAfterStop(r.state.stopped), 60000);
  }
  assert.match(r.stopped, /day 2024-12-02, at .*unreachable/);
  assert.equal(read(dir, '2024-12-02'), null);
  const state = readState(dir);
  state.unread.passDay = '2024-12-02';
  state.unread.stops = 0;
  state.stopped = null;
  (await import('../history/cn-backfill.mjs')).writeState(dir, state);
  for (let i = 0; i < 40 && !(r?.state.done); i++) {
    r = await backfill({...opts, search: quiet(s.fetcher, clock)});
    if (waitAfterStop(r.state.stopped) === Infinity) break;
    clock.t += Math.max(waitAfterStop(r.state.stopped), 60000);
  }
  assert.equal(r.state.done, true, r.stopped);
  assert.equal(read(dir, '2024-12-02').filter((x) => x.status === 'unreachable').length, bad.length);
});

test('a gone page that answers something else when read again keeps its first answer', async () => {
  for (const second of [410, {status: 302, location: 'https://www.msa.gov.cn/elsewhere.html'}]) {
    const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
    let first = true;
    const rows = [row('a2', '2024-12-02', 2), row('flap', '2024-12-02', 9), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
    const {fetcher} = site({[SH.url]: rows}, {articles: {flap: () => (first ? ((first = false), 404) : second)}});
    const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
    const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'});
    assert.equal(r.state.done, true, `${JSON.stringify(second)}: ${r.stopped}`);
    assert.deepEqual(read(dir, '2024-12-02').map((x) => x.status), ['read', 'http-404']);
  }
});

test('a gone page that fails when read again holds its day like a failing article', async () => {
  // 404, then 502 in the run, then the article: the day waits and gets the article.
  {
    const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
    const answers = [404, 502];
    const rows = [row('a2', '2024-12-02', 2), row('flap', '2024-12-02', 9), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
    const {fetcher} = site({[SH.url]: rows}, {articles: {flap: () => answers.shift()}});
    const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
    const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
    let r = await backfill({...opts, search: quiet(fetcher, clock)});
    assert.match(r.stopped, /flap\.html answered 502/);
    assert.equal(read(dir, '2024-12-02'), null);
    r = await backfill({...opts, search: quiet(fetcher, clock), retry: true});
    assert.equal(r.state.done, true, r.stopped);
    assert.deepEqual(read(dir, '2024-12-02').map((x) => x.status), ['read', 'read']);
  }
  // 404 and then 502 for good: after FAIL_RUNS runs over a day, the first answer is kept.
  {
    const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
    let n = 0;
    const rows = [row('a2', '2024-12-02', 2), row('flap', '2024-12-02', 9), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
    const {fetcher} = site({[SH.url]: rows}, {articles: {flap: () => (n++ % 2 === 0 ? 404 : 502)}});
    const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
    const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
    let r;
    for (let i = 0; i < 20 && !(r?.state.done); i++) {
      r = await backfill({...opts, search: quiet(fetcher, clock)});
      if (waitAfterStop(r.state.stopped) === Infinity) break;
      clock.t += Math.max(waitAfterStop(r.state.stopped), 60000);
    }
    assert.equal(r.state.done, true, r.stopped);
    assert.deepEqual(read(dir, '2024-12-02').map((x) => x.status), ['read', 'http-404']);
  }
});

test('unread marks of the days before a day let pass do not stop the next day', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [];
  for (let i = 0; i < 21; i++) rows.push(row(`r${i}`, '2024-12-04', i));
  for (let i = 0; i < 19; i++) rows.push(row(`g${i}`, '2024-12-04', 30 + i));
  rows.push(row('x3', '2024-12-03', 60), row('x2', '2024-12-02', 61), row('o1', '2024-12-01', 62), row('old', '2024-11-30', 0));
  const gone = Object.fromEntries(rows.filter((x) => /^(g|x)/.test(x.id)).map((x) => [x.id, 404]));
  const {fetcher} = site({[SH.url]: rows}, {limit: 20, articles: gone});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-04', from: '2024-12-01'};
  let r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.match(r.stopped, /day 2024-12-03,/);
  const state = readState(dir);
  state.unread.passDay = '2024-12-03';
  state.unread.stops = 0;
  state.stopped = null;
  (await import('../history/cn-backfill.mjs')).writeState(dir, state);
  r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.done, true, r.stopped);
});

test('a stop only a person can end says so: a wrong day to pass, or unread articles stopping again at one place', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [];
  for (let i = 0; i < 22; i++) rows.push(row(`e${i}`, '2024-12-02', i));
  rows.push(row('o1', '2024-12-01', 50), row('old', '2024-11-30', 0));
  const empty = {status: 200, body: '<html><head><meta name="PubDate" content="2024-12-02 10:00"></head><body></body></html>'};
  const {fetcher} = site({[SH.url]: rows}, {limit: 20, articles: Object.fromEntries(rows.filter((x) => x.id.startsWith('e')).map((x) => [x.id, empty]))});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
  let r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.stopped.person, undefined);
  clock.t += waitAfterStop(r.state.stopped) + 60000;
  r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.stopped.person, true);
  const state = readState(dir);
  state.unread.passDay = '2024-12-01';
  state.unread.stops = 0;
  state.stopped = null;
  (await import('../history/cn-backfill.mjs')).writeState(dir, state);
  r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.match(r.stopped, /unread\.passDay is/);
  assert.equal(r.state.stopped.person, true);
});

test('a page gone for a moment is read again at the end of its day', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  let first = true;
  const rows = [row('a2', '2024-12-02', 2), row('flap', '2024-12-02', 9), row('gone', '2024-12-02', 8), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
  const {fetcher, calls} = site({[SH.url]: rows}, {articles: {flap: () => (first ? ((first = false), 404) : undefined), gone: 404}});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'});
  assert.equal(r.state.done, true, r.stopped);
  assert.deepEqual(read(dir, '2024-12-02').map((x) => [x.url.split('/').pop(), x.status]), [['a2.html', 'read'], ['flap.html', 'read'], ['gone.html', 'http-404']]);
  assert.equal(calls.filter((u) => u.endsWith('/gone.html')).length, 2);
});

test('a run out of time with failed articles on the way stops and waits', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [row('bad', '2024-12-02', 9), ...Array.from({length: 30}, (_, i) => row(`d${i}`, '2024-12-02', 10 + i)), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
  const s = site({[SH.url]: rows}, {limit: 40, articles: {bad: 503}});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  // Time for robots, the list, the failing article and a few more articles.
  const budgetMs = 10000;
  const r = await backfill({dir, search: quiet(s.fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01', budgetMs});
  assert.ok(s.calls.some((u) => u.endsWith('/d0.html')) && !s.calls.some((u) => u.endsWith('/d29.html')), 'not out of time');
  assert.match(r.stopped, /bad\.html answered 503/);
  assert.ok(waitAfterStop(r.state.stopped) > 0);
  assert.equal(read(dir, '2024-12-02'), null);
});

test('three articles failing in a row while the last article read fails too stop before the rest of the day', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  let down = false;
  const rows = [row('a2', '2024-12-02', 2), ...['b1', 'b2', 'b3'].map((b, i) => row(b, '2024-12-02', 10 + i)), ...Array.from({length: 5}, (_, i) => row(`rest${i}`, '2024-12-02', 20 + i)), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
  const fail = () => (down ? 503 : undefined);
  const {fetcher, calls} = site({[SH.url]: rows}, {limit: 20, articles: {b1: () => ((down = true), 503), b2: fail, b3: fail, a2: fail, ...Object.fromEntries(Array.from({length: 5}, (_, i) => [`rest${i}`, fail]))}});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'});
  assert.match(r.stopped, /answered 503/);
  assert.ok(!calls.some((u) => /\/rest\d\.html$/.test(u)), 'read on past the outage');
});

test('articles answering 404 page after page stop the backfill though the last article read still reads', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push(row(`n${i}`, '2024-12-10', i));
  for (let d = 9; d >= 1; d--) for (let i = 0; i < 15; i++) rows.push(row(`g${d}x${i}`, `2024-12-0${d}`, i));
  rows.push(row('old', '2024-11-30', 0));
  const {fetcher} = site({[SH.url]: rows}, {limit: 20, articles: Object.fromEntries(rows.filter((x) => x.id.startsWith('g')).map((x) => [x.id, 404]))});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-10', from: '2024-12-01'};
  let r;
  for (let i = 0; i < 20; i++) {
    r = await backfill({...opts, search: quiet(fetcher, clock)});
    if (waitAfterStop(r.state.stopped) === Infinity) break;
    clock.t += waitAfterStop(r.state.stopped) + 60000;
  }
  assert.equal(r.state.stopped.count, MAX_STOPS);
  const gone = days('2024-12-01', '2024-12-09').flatMap((d) => read(dir, d) || []);
  assert.ok(gone.length < UNREAD_LIMIT, `${gone.length} rows of 404 written`);
});

test('unread articles do not write a day at each restart, and the backfill goes on once they read', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [];
  for (let d = 9; d >= 1; d--) for (let i = 0; i < 15; i++) rows.push(row(`d${d}x${i}`, `2024-12-0${d}`, i));
  rows.push(row('old', '2024-11-30', 0));
  let broken = true;
  const empty = (date) => () => (broken ? {status: 200, body: `<html><head><meta name="PubDate" content="${date} 10:00"></head><body></body></html>`} : undefined);
  const {fetcher} = site({[SH.url]: rows}, {limit: 20, articles: Object.fromEntries(rows.filter((x) => x.date <= '2024-12-08').map((x) => [x.id, empty(x.date)]))});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-09', from: '2024-12-01'};
  for (let i = 0; i < 4; i++) {
    const r = await backfill({...opts, search: quiet(fetcher, clock)});
    assert.match(r.stopped, /were not read/);
    clock.t += waitAfterStop(r.state.stopped) + 60000;
  }
  const written = days('2024-12-01', '2024-12-08').flatMap((d) => read(dir, d) || []);
  assert.ok(written.length <= 15, `${written.length} unread rows written`);
  broken = false;
  let r;
  for (let i = 0; i < 10 && !(r?.state.done); i++) r = await backfill({...opts, search: quiet(fetcher, clock), retry: true});
  assert.equal(r.state.done, true, r.stopped);
});

test('articles failing ten in a row on one day are stored as unreachable together', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const bad = Array.from({length: 10}, (_, i) => `b${i}`);
  const rows = [row('a2', '2024-12-02', 2), ...bad.map((b, i) => row(b, '2024-12-02', 10 + i)), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
  const s = site({[SH.url]: rows}, {limit: 20, articles: Object.fromEntries(bad.map((b) => [b, 503]))});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const start = clock.t;
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
  let r;
  for (let i = 0; i < 40 && !(r?.state.done); i++) {
    r = await backfill({...opts, search: quiet(s.fetcher, clock)});
    if (waitAfterStop(r.state.stopped) === Infinity) break;
    clock.t += Math.max(waitAfterStop(r.state.stopped), 60000);
  }
  assert.equal(r.state.done, true, r.stopped);
  assert.ok(clock.t - start < 60 * 3600000, `${(clock.t - start) / 3600000} hours`);
  assert.equal(read(dir, '2024-12-02').filter((x) => x.status === 'unreachable').length, bad.length);
});

test('an article that reads between its failed runs is not stored as unreachable', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  // bad fails in every other run; held fails in all, and holds the day.
  let run = 0;
  const rows = [row('bad', '2024-12-02', 9), row('held', '2024-12-02', 8), row('a2', '2024-12-02', 2), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
  const s = site({[SH.url]: rows}, {articles: {bad: () => (run % 2 === 0 ? 503 : undefined), held: 503}});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
  let r;
  for (; run < 40 && !(r?.state.done); run++) {
    r = await backfill({...opts, search: quiet(s.fetcher, clock)});
    if (waitAfterStop(r.state.stopped) === Infinity) break;
    clock.t += Math.max(waitAfterStop(r.state.stopped), 60000);
  }
  assert.equal(r.state.done, true, r.stopped);
  assert.deepEqual(read(dir, '2024-12-02').map((x) => [x.url.split('/').pop(), x.status]), [['bad.html', 'read'], ['held.html', 'unreachable'], ['a2.html', 'read']]);
});

test('a state that kept only the number of failed runs still reads', async () => {
  const {s, clock, opts} = failingDay();
  await backfill({...opts, search: quiet(s.fetcher, clock), retry: true});
  const state = readState(opts.dir);
  const bad = Object.keys(state.failing)[0];
  state.failing[bad] = 1;
  (await import('../history/cn-backfill.mjs')).writeState(opts.dir, state);
  const r = await backfill({...opts, search: quiet(s.fetcher, clock), retry: true});
  assert.match(r.stopped, /bad\.html answered 503/);
  assert.equal(r.state.failing[bad].runs, 2);
});

test('refusals of an article do not count towards storing it as unreachable', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [row('a2', '2024-12-02', 2), row('bad', '2024-12-02', 9), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
  const answers = [403, 403, 403, 503];
  const s = site({[SH.url]: rows});
  const fetcher = async (url, init) => (url.endsWith('/bad.html') ? {status: answers.shift() ?? 503, headers: {get: () => null}, text: async () => ''} : s.fetcher(url, init));
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
  for (let i = 0; i < 3; i++) assert.match((await backfill({...opts, search: quiet(fetcher, clock), retry: true})).stopped, /^refused: /);
  const r = await backfill({...opts, search: quiet(fetcher, clock), retry: true});
  assert.match(r.stopped, /^failed: .*503/);
  assert.equal(read(dir, '2024-12-02'), null);
});

test('several articles of one day that keep failing do not stop the backfill for good', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const bad = ['b1', 'b2', 'b3', 'b4'];
  const rows = [row('a2', '2024-12-02', 2), ...bad.map((b, i) => row(b, '2024-12-02', 10 + i)), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
  const s = site({[SH.url]: rows}, {articles: Object.fromEntries(bad.map((b) => [b, 503]))});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'};
  let r;
  for (let i = 0; i < 40 && !(r?.state.done); i++) {
    r = await backfill({...opts, search: quiet(s.fetcher, clock)});
    if (waitAfterStop(r.state.stopped) === Infinity) break;
    clock.t += Math.max(waitAfterStop(r.state.stopped), 60000);
  }
  assert.equal(r.state.done, true, r.stopped);
  assert.deepEqual(read(dir, '2024-12-02').map((x) => x.status), ['read', 'unreachable', 'unreachable', 'unreachable', 'unreachable']);
});

test('real last pages of an old and a static list (2026-12-11) read every row, with or without warning words', () => {
  for (const [id, file, n, oldest] of [['js', 'js-list-18.html', 11, '2016-04-15'], ['jx-local', 'jx-local-list-3.html', 8, '2015-11-09']]) {
    const source = bureaus().find((b) => b.id === id);
    const html = fixture(file);
    const rows = listRows(html, source.url);
    assert.equal(rows.length, n, id);
    assert.equal(rows.at(-1).date, oldest, id);
    assert.ok(rows.every((r) => r.date && !r.attachment), id);
    assert.deepEqual(listRows(bare(html), source.url).map((r) => [r.url, r.date]), rows.map((r) => [r.url, r.date]), id);
  }
});

test('a backfill that writes no day for two days says it needs a look and leaves the next run to the schedule', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  let down = true;
  const rows = [row('b1', '2024-12-02', 1), row('b2', '2024-12-02', 2), row('a1', '2024-12-01', 3), row('a0', '2024-11-30', 0)];
  const fail = () => (down ? 502 : undefined);
  const {fetcher} = site({[SH.url]: rows}, {articles: {b1: fail, b2: fail}});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const t0 = clock.t;
  const opts = {dir, now: () => clock.t, sleep: async (ms) => { clock.t += ms; }, sources: [SH], end: '2024-12-02', from: '2024-12-01', waitMaxMs: 90 * 60000};
  let r, first = null;
  for (let i = 0; i < 100 && !first; i++) {
    r = await backfill({...opts, search: quiet(fetcher, clock)});
    if (r.alert) first = r;
    else {
      assert.ok(clock.t - t0 <= STALE_MS + 3 * 3600000, `no alert after ${(clock.t - t0) / 3600000} h`);
      if (!r.more) clock.t += 3 * 3600000;
    }
  }
  assert.ok(first, 'never said it needs a look');
  assert.ok(clock.t - t0 > STALE_MS);
  assert.ok(first.state.stopped.count < MAX_STOPS);
  assert.match(first.alert, /^no day written since 2026-12-11T00:00:\d\d.\d+Z; last stop: failed: .*answered 502/);
  assert.equal(first.more, false);
  // Once days are written again, the runs hand over again.
  down = false;
  clock.t += 24 * 3600000;
  r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.done, true, r.stopped);
  assert.equal(r.alert, null);
});

test('a page gone and then failing when read again at the end of a run out of time stops the run', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  let g1 = 0;
  const rows = [row('a2', '2024-12-02', 2), row('g1', '2024-12-02', 8), row('g2', '2024-12-02', 9), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
  // g1 answers 404, then 502 as the run runs out of time.
  const {fetcher} = site({[SH.url]: rows}, {articles: {g1: () => (g1++ === 0 ? 404 : ((clock.t += 10 * 3600000), 502)), g2: 404}});
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01', budgetMs: 3600000});
  assert.match(r.stopped || '', /g1\.html answered 502/);
  assert.ok(waitAfterStop(r.state.stopped) > 0);
  assert.equal(read(dir, '2024-12-02'), null);
});

test('a run that is to fail for a look does not sleep through the wait first', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const {writeState} = await import('../history/cn-backfill.mjs');
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const {fetcher, calls} = site({[SH.url]: [row('a1', '2024-12-01', 1)]});
  const opts = {dir, now: () => clock.t, sleep: async (ms) => { clock.t += ms; }, sources: [SH], end: '2024-12-02', from: '2024-12-01', waitMaxMs: 90 * 60000};
  await backfill({...opts, search: quiet(fetcher, clock), budgetMs: 0});
  const state = readState(dir);
  state.stopped = {at: new Date(clock.t - 5 * 3600000).toISOString(), reason: 'failed: test', refused: false, retryNow: false, count: 2, person: true};
  writeState(dir, state);
  const r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.slept, undefined);
  assert.match(r.alert, /^waits for a person \(stop 2\)/);
  assert.equal(r.more, false);
  assert.ok(calls.length <= 2, 'read on');
});

test('undated rows set aside ask for a look until a person has seen them', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const {writeState} = await import('../history/cn-backfill.mjs');
  const rows = [row('a2', '2024-12-02', 2), {id: 'nd', date: null, title: '作业—沪航警7/24'}, row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)];
  const {fetcher} = site({[SH.url]: rows});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01', waitMaxMs: 90 * 60000};
  // Read to the end, and still a look asked for, also by the runs after.
  let r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.state.done, true, r.stopped);
  assert.equal(r.state.skipped.length, 1);
  assert.match(r.alert, /^1 list rows set aside, undated or dated out of range/);
  assert.equal(r.more, false);
  r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.match(r.alert, /^1 list rows set aside/);
  const state = readState(dir);
  state.skippedSeen = 1;
  writeState(dir, state);
  r = await backfill({...opts, search: quiet(fetcher, clock)});
  assert.equal(r.alert, null);
});

{
  const shRows = [row('a6', '2024-12-06', 6), row('a5', '2024-12-05', 5), row('a4', '2024-12-04', 4), row('a3', '2024-12-03', 3), row('a2', '2024-12-02', 2), row('a1', '2024-12-01', 1)];
  const lnRows = [row('b1', '2024-11-29', 11)];
  const ids = (dir) => ['2024-12-06', '2024-12-05', '2024-12-04', '2024-12-03', '2024-12-02', '2024-12-01'].flatMap((d) => (read(dir, d) || []).map((x) => x.url.match(/(\w+)\.html$/)[1]));
  const page2 = SH.url.replace(/index\.jhtml$/, 'index_2.jhtml');
  const run = async (times, answer) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
    const s = site({[SH.url]: shRows, [LN.url]: lnRows});
    let left = times, asked = 0;
    const fetcher = async (url, init) => {
      if (url !== page2) return s.fetcher(url, init);
      asked++;
      if (left-- <= 0) return s.fetcher(url, init);
      return answer(s, init);
    };
    const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
    const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH, LN], end: '2024-12-06', from: '2024-12-01'});
    return {r, dir, asked};
  };
  const earlier = (s, init) => s.fetcher(SH.url, init);
  const short = async (s, init) => {
    const res = await s.fetcher(page2, init);
    const body = (await res.text()).replace(/<li>[\s\S]*?<\/li>/, '');
    return {...res, text: async () => body};
  };
  for (const [name, answer, why] of [['the page before it', earlier, /sh page 2: the page says it is page 1/], ['fewer rows than its share', short, /sh page 2: 1 rows on page 2 of 3 of a list of 6/]]) {
    test(`a list page that answers with ${name} is read again, and stops the run while it stays so`, async () => {
      const once = await run(1, answer);
      assert.equal(once.r.stopped, null);
      assert.equal(once.r.state.done, true);
      assert.deepEqual(ids(once.dir), ['a6', 'a5', 'a4', 'a3', 'a2', 'a1']);
      const always = await run(Infinity, answer);
      assert.match(always.r.stopped, why);
      assert.equal(always.asked, 3);
      assert.equal(read(always.dir, '2024-12-04'), null);
    });
  }
}

for (const [name, answer] of [['a 408', {status: 408}], ['a page that is not an article', {status: 200, body: '<html><head><title>请稍候</title></head><body>正在验证</body></html>'}]]) {
  test(`${name} for an article once is read again after the day, and the article is stored as read`, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
    const lists = {[SH.url]: [row('a2', '2024-12-02', 2), row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)]};
    let left = 1;
    const {fetcher} = site(lists, {articles: {a1: () => (left-- > 0 ? answer : null)}});
    const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
    // A 408 is tried again in the run, as a 5xx is (a moment later here).
    const search = client({fetcher: async (...a) => { clock.t += 1000; return fetcher(...a); }, sleep: async (ms) => { clock.t += ms; }, now: () => clock.t, gap: 0, waits: [1000]});
    const r = await backfill({dir, search, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-02', from: '2024-12-01'});
    assert.equal(r.stopped, null);
    assert.equal(read(dir, '2024-12-01')[0].status, 'read');
  });
}

test('a list read from another address than the backfill began with stops the run', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  // The first run stops at an article that does not answer, before the end.
  const {fetcher} = site({[SH.url]: [row('a1', '2024-12-01', 1)]}, {articles: {a1: 500}});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const opts = {dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, retry: true, end: '2024-12-02', from: '2024-12-01'};
  const first = await backfill({...opts, sources: [SH]});
  assert.ok(first.stopped && !first.state.done);
  assert.deepEqual(readState(dir).urls, {sh: SH.url});
  await assert.rejects(backfill({...opts, sources: [{...SH, url: SH.url.replace('index.jhtml', 'other/index.jhtml')}]}), /list address of sh changed/);
  await assert.doesNotReject(backfill({...opts, sources: [SH]}));
});

test("an article's attachments and pictures in its body are kept with its text, not the page's foot", async () => {
  const html = fixture('sh-article.html').replace(/(<div class="foot_but")/, '施工水域示意图见附件<a href="/upload/x/abc.pdf#p">abc.pdf</a><img src=\'area.png\'><a href="javascript:void(0)">x</a>$1');
  const r = await articleRow(html, {url: 'https://www.msa.gov.cn/html/cnmsa/hxaq/article/2024/a.html', title: '东海航警', date: '2024-12-06', raw: '2024-12-06'}, SH);
  assert.equal(r.status, 'read');
  assert.match(r.text, /施工水域示意图见附件/);
  assert.deepEqual(r.links, [{kind: 'link', url: 'https://www.msa.gov.cn/upload/x/abc.pdf'}, {kind: 'image', url: 'https://www.msa.gov.cn/html/cnmsa/hxaq/article/2024/area.png'}]);
  const plain = await articleRow(fixture('sh-article.html'), {url: 'https://www.msa.gov.cn/html/cnmsa/hxaq/article/2024/a.html', title: '东海航警', date: '2024-12-06', raw: '2024-12-06'}, SH);
  assert.equal(plain.links, undefined);
});

test('each day written keeps the commit of the code that read it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const {fetcher} = site({[SH.url]: [row('a1', '2024-12-01', 1), row('a0', '2024-11-30', 0)]});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, search: quiet(fetcher, clock), now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-01', from: '2024-12-01', code: 'abc123'});
  assert.equal(r.state.days['2024-12-01'].code, 'abc123');
});

test('a real article page the site serves with an empty body (Tianjin 津航警0089, 2021) is stored as empty, with its title, number, time and summary', async () => {
  const TJ = bureaus().find((b) => b.id === 'tj');
  const r = await articleRow(fixture('tj-empty-article.html'), {url: 'https://www.msa.gov.cn/html/cnmsa/hxaq/article/2021/0a476eeb6ea349659c81e6afa3914079.html', title: '设备装船施工作业——津航警0089', date: '2021-05-24', raw: '2021-05-24'}, TJ);
  assert.equal(r.status, 'empty');
  assert.equal(r.title, '设备装船施工作业——津航警0089');
  assert.equal(r.docNo, '津航警0089');
  assert.equal(r.ownId, undefined);
  assert.equal(r.publication.raw, '2021-05-24 11:33');
  assert.equal(r.publication.date, '2021-05-24');
  assert.equal(r.publication.precision, 'minute');
  assert.match(r.summary, /^天津港，定于5月25日0800时至1900时，由“秦航工206”轮在天津港汇盛码头N35泊位前沿150米水域范围内进行设备装船施工作业。希各航船注意。$/);
  assert.equal(r.text, undefined);
});

test('a body element with only a picture or a link, or no body element at all, is not an empty page', async () => {
  const listed = {url: 'https://www.msa.gov.cn/html/cnmsa/hxaq/article/2021/d.html', title: 't', date: '2021-05-24', raw: '2021-05-24'};
  const head = '<head><meta name="ArticleTitle" content="t"><meta name="PubDate" content="2021-05-24 10:00"><meta name="Description" content="s"></head>';
  const page = (inner) => `<html>${head}<body><div class="text" id="ch_p"><!-- c -->${inner}<div class="foot_but"><a href="javascript:;">收藏</a></div></div></body></html>`;
  assert.equal((await articleRow(page('  &nbsp; <p> </p>'), listed, SH)).status, 'empty');
  assert.equal((await articleRow(page('<p><img src="/a.png"></p>'), listed, SH)).status, 'no-body');
  assert.equal((await articleRow(page('<a href="/a.pdf"></a>'), listed, SH)).status, 'no-body');
  assert.equal((await articleRow(`<html>${head}<body></body></html>`, listed, SH)).status, 'no-body');
});

const emptyArticle = (date, title) => ({status: 200, body: `<html><head><meta name="ArticleTitle" content="${title}"><meta name="PubDate" content="${date} 10:00"><meta name="Description" content="${title}，东海"></head><body><div class="text" id="ch_p"> <!-- x --> <div class="foot_but"><a href="javascript:;">打印本页</a></div></div></body></html>`});

test('a day of pages the site serves empty is written while the last article read still reads, and counts neither way', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push(row(`n${i}`, '2024-12-03', i));
  for (let i = 0; i < 30; i++) rows.push(row(`e${i}`, '2024-12-02', 20 + i));
  rows.push(row('o1', '2024-12-01', 50), row('old', '2024-11-30', 0));
  const articles = Object.fromEntries(rows.filter((x) => x.id.startsWith('e')).map((x) => [x.id, emptyArticle(x.date, x.title)]));
  const {fetcher, calls} = site({[SH.url]: rows}, {limit: 20, articles});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-03', from: '2024-12-01', search: quiet(fetcher, clock)});
  assert.equal(r.stopped, null);
  assert.equal(r.state.done, true);
  const day = read(dir, '2024-12-02');
  assert.equal(day.length, 30);
  assert.ok(day.every((x) => x.status === 'empty' && x.summary === `${x.title}，东海` && !x.html));
  assert.equal(r.state.days['2024-12-02'].status.empty, 30);
  assert.ok(!r.state.unread.window.includes('x'));
  // The last article read (of 2024-12-03) was read again once for the day.
  assert.equal(calls.filter((u) => u.endsWith('/n9.html')).length, 2);
});

test('pages served empty while the last article read no longer reads either count as not read and stop the backfill', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push(row(`n${i}`, '2024-12-03', i));
  for (let i = 0; i < 30; i++) rows.push(row(`e${i}`, '2024-12-02', 20 + i));
  rows.push(row('o1', '2024-12-01', 50), row('old', '2024-11-30', 0));
  let broken = false;
  const articles = Object.fromEntries(rows.filter((x) => x.id.startsWith('e')).map((x) => [x.id, () => { broken = true; return emptyArticle(x.date, x.title); }]));
  // Once the site serves empty pages, the articles of 2024-12-03 are empty too.
  for (const x of rows.filter((y) => y.id.startsWith('n'))) articles[x.id] = () => (broken ? emptyArticle(x.date, x.title) : {status: 200, body: `<html><head><meta name="PubDate" content="${x.date} 10:00"></head><body><div class="ch_p">${x.title}，东海，希各航船注意。</div></body></html>`});
  const {fetcher} = site({[SH.url]: rows}, {limit: 20, articles});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-03', from: '2024-12-01', search: quiet(fetcher, clock)});
  assert.match(r.stopped, new RegExp(`^failed: ${UNREAD_LIMIT} of the last \\d+ articles were not read \\(day 2024-12-02, .*, empty\\)`));
  assert.equal(read(dir, '2024-12-02'), null);
  assert.ok(read(dir, '2024-12-03'));
});

test('a failed fetch of the last article read settles nothing: the next page served empty checks it again', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cn-'));
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push(row(`n${i}`, '2024-12-03', i));
  for (let i = 0; i < 30; i++) rows.push(row(`e${i}`, '2024-12-02', 20 + i));
  rows.push(row('o1', '2024-12-01', 50), row('old', '2024-11-30', 0));
  const articles = Object.fromEntries(rows.filter((x) => x.id.startsWith('e')).map((x) => [x.id, emptyArticle(x.date, x.title)]));
  let n9 = 0;
  articles.n9 = () => (++n9 === 2 ? {status: 503, body: ''} : {status: 200, body: '<html><head><meta name="PubDate" content="2024-12-03 10:00"></head><body><div class="ch_p">n9，东海，希各航船注意。</div></body></html>'});
  const {fetcher, calls} = site({[SH.url]: rows}, {limit: 20, articles});
  const clock = {t: Date.parse('2026-12-11T00:00:00Z')};
  const r = await backfill({dir, now: () => clock.t, sleep: async () => {}, sources: [SH], end: '2024-12-03', from: '2024-12-01', search: quiet(fetcher, clock)});
  assert.equal(r.stopped, null);
  assert.equal(read(dir, '2024-12-02').length, 30);
  assert.ok(!r.state.unread.window.includes('x'));
  assert.equal(calls.filter((u) => u.endsWith('/n9.html')).length, 3);
});
