// Read-only probe of how the Korean AIM NOTAM search pages its results.
// robots.txt first; one request at a time, 10 s apart. JSON summary to argv[2].
import {writeFileSync} from 'node:fs';

const BASE = 'https://aim.koca.go.kr';
const UA = 'notam-archive';
const out = process.argv[2] || 'probe.json';
const result = {at: new Date().toISOString(), robots: null, scripts: [], searches: []};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let last = 0;
async function pace() { const w = last + 10000 - Date.now(); if (w > 0) await sleep(w); last = Date.now(); }

async function get(url) {
  await pace();
  const r = await fetch(url, {headers: {'user-agent': UA}, redirect: 'manual', signal: AbortSignal.timeout(30000)});
  return {status: r.status, text: await r.text()};
}

function snippets(text, words) {
  const out = [];
  for (const w of words) {
    let i = -1, n = 0;
    while ((i = text.indexOf(w, i + 1)) >= 0 && n < 6) { out.push({w, s: text.slice(Math.max(0, i - 300), i + 300)}); n++; }
  }
  return out;
}

async function search(label, extra) {
  await pace();
  const body = new URLSearchParams({
    sch_inorout: 'I', sch_airport: 'RJJJ', sch_fir: '',
    sch_from_date: '2023-12-12', sch_from_time: '0000', sch_to_date: '2023-12-13', sch_to_time: '0000',
    sch_series: '', sch_notam_no: '', sch_qcode: '', sch_full_text: '', sch_select: '',
    sch_elevation_min: '', sch_elevation_max: '',
    ibsheetPageNo: '1', ibsheetRowPerPage: '100', ...extra,
  });
  const rec = {label, extra};
  try {
    const r = await fetch(`${BASE}/xNotam/searchAllNotam.do`, {
      method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(60000),
      headers: {'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        accept: 'application/json, text/javascript, */*; q=0.01', 'x-requested-with': 'XMLHttpRequest',
        referer: `${BASE}/xNotam/index.do?type=search&language=en_US`, origin: BASE},
    });
    rec.status = r.status;
    const t = await r.text();
    rec.bytes = t.length;
    try {
      const j = JSON.parse(t);
      rec.keys = Object.keys(j);
      rec.total = j.Total;
      rec.other = Object.fromEntries(Object.entries(j).filter(([k]) => k !== 'DATA'));
      const seqs = (j.DATA || []).map((d) => String(d.SEQ));
      rec.rows = seqs.length;
      rec.seqs = seqs;
    } catch { rec.head = t.slice(0, 300); }
  } catch (e) { rec.error = String(e); }
  result.searches.push(rec);
  console.log(label, rec.status, rec.total, rec.rows);
}

const robots = await get(`${BASE}/robots.txt`);
result.robots = {status: robots.status, text: robots.text.slice(0, 2000)};
// Only Googlebot is restricted (checked 2026-12-10); stop if that changed.
if (!/^user-agent:\s*googlebot/im.test(robots.text) || /^user-agent:\s*\*/im.test(robots.text)) {
  result.stopped = 'robots.txt changed';
} else {
  const page = await get(`${BASE}/xNotam/index.do?type=search&language=en_US`);
  const srcs = [...page.text.matchAll(/<script[^>]+src=["']([^"']+)["']/g)].map((m) => m[1]).filter((s) => !/^https?:/.test(s) || s.startsWith(BASE));
  result.page = {status: page.status, scripts: srcs, snippets: snippets(page.text, ['searchAllNotam', 'PageNo', 'RowPerPage', 'Paging'])};
  for (const s of srcs.filter((s) => !/jquery|ibsheet\/ibsheet\.js|ibleaders/i.test(s)).slice(0, 8)) {
    const url = s.startsWith('http') ? s : new URL(s, `${BASE}/xNotam/`).href;
    const js = await get(url);
    const sn = snippets(js.text, ['searchAllNotam', 'PageNo', 'RowPerPage', 'SearchMode', 'Paging']);
    result.scripts.push({url, status: js.status, bytes: js.text.length, snippets: sn});
  }
  await search('page1 rows100', {});
  await search('page2 rows100', {ibsheetPageNo: '2'});
  await search('page1 rows1000', {ibsheetRowPerPage: '1000'});
  await search('page1 rows200', {ibsheetRowPerPage: '200'});
  await search('page2 + pageNo', {ibsheetPageNo: '2', pageNo: '2', iPageNo: '2', currentPage: '2', page: '2'});
  await search('rows100 start100', {ibsheetPageNo: '2', start: '100', startRow: '100', offset: '100'});
}
writeFileSync(out, JSON.stringify(result, null, 1));
