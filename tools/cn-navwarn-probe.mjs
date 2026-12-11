// Read-only probe for the China MSA navigational-warning backfill: for each
// local MSA list the collector reads, the total count, the page where
// warnings published before FROM begin, whether the list is in date order,
// and one older article run through the collector's own parsers.
//   node --experimental-transform-types --import ./runtime/register.mjs tools/cn-navwarn-probe.mjs <out.json> <fixtures dir>
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {chinaFirstPageEntries, chinaCmsPagination, parseChinaFirstPageArticle} from '../site/lib/nav-china-first-page.ts';
import {navSources} from '../site/lib/nav-sources.ts';

const UA = 'notam-archive';
const FROM = '2024-12-01';
const GAP = 3000;
const IDS = ['ln', 'tj', 'hb', 'sd', 'lyg', 'js', 'sh', 'zj', 'fj', 'gd', 'sz', 'gx', 'hn', 'cj', 'js-local', 'jx-local'];
const [outFile, fixtures] = process.argv.slice(2);
mkdirSync(fixtures, {recursive: true});
const wait = (ms) => new Promise((s) => setTimeout(s, ms));
let requests = 0;
async function get(url) {
  requests++;
  try {
    const res = await fetch(url, {headers: {'user-agent': UA}, redirect: 'manual', signal: AbortSignal.timeout(30000)});
    const body = await res.text();
    await wait(GAP);
    return {status: res.status, body};
  } catch (e) {
    await wait(GAP);
    return {status: 0, error: String(e.cause?.code || e.message), body: ''};
  }
}
const pageUrl = (base, n) => (n === 1 ? base : base.replace(/index\.(j?html)$/, `index_${n}.$1`));
function listOf(html, base) {
  const entries = chinaFirstPageEntries(html, base);
  const dates = entries.map((e) => e.publication?.date || null);
  const known = dates.filter(Boolean);
  const ordered = known.every((d, i) => i === 0 || d <= known[i - 1]);
  return {entries, dates, ordered, newest: known[0] || null, oldest: known.at(-1) || null, undated: dates.length - known.length};
}
const out = {from: FROM, at: new Date().toISOString(), sources: {}};
for (const id of IDS) {
  const source = navSources.find((s) => s.id === id);
  const r = {url: source.url};
  out.sources[id] = r;
  try {
    const first = await get(source.url);
    r.status = first.status;
    if (first.status !== 200) { r.error = first.error || `HTTP ${first.status}`; continue; }
    const pag = chinaCmsPagination(first.body, source.url);
    const m = (k) => first.body.match(new RegExp(`pageParam\\.${k}\\s*=\\s*(\\d+)`))?.[1];
    r.count = m('count') ? Number(m('count')) : null;
    r.limit = m('limit') ? Number(m('limit')) : null;
    r.pagination = pag;
    const l1 = listOf(first.body, source.url);
    r.page1 = {n: l1.entries.length, newest: l1.newest, oldest: l1.oldest, ordered: l1.ordered, undated: l1.undated, sample: l1.entries.slice(0, 2).map((e) => ({title: e.title, url: e.url, date: e.publication?.raw}))};
    if (id === 'sh') writeFileSync(path.join(fixtures, 'sh-list-1.html'), first.body);
    const pages = r.count && r.limit ? Math.ceil(r.count / r.limit) : null;
    r.pages = pages;
    if (!pages || pages < 2) { r.cross = l1.oldest && l1.oldest < FROM ? 1 : null; continue; }
    // The first page whose oldest row is before FROM.
    let lo = 1, hi = pages, cache = {};
    const oldestOn = async (n) => {
      if (cache[n] !== undefined) return cache[n];
      const p = await get(pageUrl(source.url, n));
      if (p.status !== 200) throw new Error(`page ${n}: HTTP ${p.status} ${p.error || ''}`);
      const l = listOf(p.body, source.url);
      cache[n] = l;
      return l;
    };
    const lp = await oldestOn(pages);
    r.last = {page: pages, n: lp.entries.length, newest: lp.newest, oldest: lp.oldest, ordered: lp.ordered};
    if (!(lp.oldest && lp.oldest < FROM)) { r.cross = null; r.note = 'whole list is newer than FROM'; continue; }
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const l = await oldestOn(mid);
      if (l.oldest && l.oldest < FROM) hi = mid; else lo = mid;
    }
    const lc = await oldestOn(hi);
    r.cross = hi;
    r.crossPage = {n: lc.entries.length, newest: lc.newest, oldest: lc.oldest, ordered: lc.ordered, undated: lc.undated};
    r.unordered = Object.entries(cache).filter(([, l]) => !l.ordered).map(([n]) => Number(n));
    // One article from the crossing page, through the collector's parser.
    const entry = lc.entries.find((e) => e.status === 'pending');
    if (entry) {
      const a = await get(entry.url);
      r.article = {status: a.status, url: entry.url, listTitle: entry.title, listDate: entry.publication?.raw};
      if (a.status === 200) {
        if (id === 'sh' || id === 'ln' || id === 'hn') writeFileSync(path.join(fixtures, `${id}-article.html`), a.body);
        const n = await parseChinaFirstPageArticle(a.body, entry, source, Date.now());
        r.article.parsed = n && {id: n.id, kind: n.chinaFirstPage.kind, title: n.chinaFirstPage.title, publication: n.chinaFirstPage.publication, textLength: n.chinaFirstPage.originals[0].text.length, text: n.chinaFirstPage.originals[0].text.slice(0, 300), shapes: n.shapes.length, start: n.start, end: n.end};
      }
    }
    if (id === 'sh') {
      const p = await get(pageUrl(source.url, hi));
      writeFileSync(path.join(fixtures, `sh-list-${hi}.html`), p.body);
    }
  } catch (e) {
    r.error = String(e.message).slice(0, 300);
  }
}
out.requests = requests;
writeFileSync(outFile, JSON.stringify(out, null, 1));
for (const [id, r] of Object.entries(out.sources)) console.log(`${id}: count ${r.count} pages ${r.pages} cross ${r.cross} ${r.error || ''}`);
console.log(`${requests} requests`);
