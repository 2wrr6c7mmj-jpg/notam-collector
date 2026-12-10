// Read-only probe of the Korean AIM NOTAM search (aim.koca.go.kr/xNotam):
// robots.txt first; searches only when robots.txt allows /xNotam/.
// One request at a time, 10 s apart. Writes a JSON summary to argv[2].
import {writeFileSync} from 'node:fs';

const BASE = 'https://aim.koca.go.kr';
const UA = 'notam-archive';
const out = process.argv[2] || 'probe.json';
const result = {at: new Date().toISOString(), robots: null, page: null, searches: []};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function robotsAllows(text, path) {
  // Groups that apply to "*" (we send a non-browser name, so only "*").
  let applies = false, sawRule = false, best = {len: -1, allow: true};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) continue;
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'user-agent') {
      if (sawRule) { applies = false; sawRule = false; }
      if (val === '*' || val.toLowerCase().includes('notam-archive')) applies = true;
      continue;
    }
    if (key === 'allow' || key === 'disallow') {
      sawRule = true;
      if (!applies || !val) continue;
      if (path.startsWith(val) && val.length > best.len) best = {len: val.length, allow: key === 'allow'};
    }
  }
  return best.allow;
}

async function get(url) {
  const r = await fetch(url, {headers: {'user-agent': UA}, redirect: 'manual', signal: AbortSignal.timeout(30000)});
  const t = await r.text();
  return {status: r.status, location: r.headers.get('location'), type: r.headers.get('content-type'), text: t};
}

async function search(label, p) {
  const body = new URLSearchParams({
    sch_inorout: p.inorout, sch_airport: p.airport || '', sch_fir: p.fir || '',
    sch_from_date: p.from.slice(0, 10), sch_from_time: p.from.slice(11, 13) + p.from.slice(14, 16),
    sch_to_date: p.to.slice(0, 10), sch_to_time: p.to.slice(11, 13) + p.to.slice(14, 16),
    sch_series: '', sch_notam_no: '', sch_qcode: '', sch_full_text: '', sch_select: '',
    sch_elevation_min: '', sch_elevation_max: '',
    ibsheetPageNo: '1', ibsheetRowPerPage: '100',
  });
  const rec = {label, params: p};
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
    let j = null;
    try { j = JSON.parse(t); } catch { rec.head = t.slice(0, 300); }
    if (j) {
      rec.keys = Object.keys(j);
      const rows = j.DATA || j.data || j.items || j.rows || [];
      rec.total = j.Total ?? j.total ?? null;
      rec.rows = rows.length;
      if (rows.length) {
        rec.fields = Object.keys(rows[0]);
        const iss = rows.map((x) => x.ISSUE_TIME).filter(Boolean).sort();
        rec.issueMin = iss[0]; rec.issueMax = iss.at(-1);
        const loc = {};
        for (const x of rows) loc[x.LOCATION] = (loc[x.LOCATION] || 0) + 1;
        rec.locations = loc;
        rec.samples = rows.slice(0, 3).map((x) => {
          const o = {};
          for (const [k, v] of Object.entries(x)) o[k] = typeof v === 'string' ? v.slice(0, 500) : v;
          return o;
        });
      }
    }
  } catch (e) { rec.error = String(e).slice(0, 300); }
  result.searches.push(rec);
}

try {
  const rb = await get(`${BASE}/robots.txt`);
  result.robots = {status: rb.status, type: rb.type, location: rb.location, text: rb.text.slice(0, 3000)};
} catch (e) { result.robots = {error: String(e).slice(0, 300)}; }

const robotsText = result.robots && result.robots.status === 200 && !/<html/i.test(result.robots.text) ? result.robots.text : '';
const robotsReadable = Boolean(result.robots && (result.robots.status === 200 || result.robots.status === 404));
result.allowed = robotsReadable && (!robotsText || robotsAllows(robotsText, '/xNotam/searchAllNotam.do'));

if (result.allowed) {
  await sleep(10000);
  try {
    const pg = await get(`${BASE}/xNotam/index.do?type=search&language=en_US`);
    const plain = pg.text.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const notes = [...plain.matchAll(/[^.。]{0,160}(저작|약관|이용|copyright|terms|disclaimer|prohibit|금지)[^.。]{0,160}/gi)].map((m) => m[0]).slice(0, 12);
    result.page = {status: pg.status, location: pg.location, bytes: pg.text.length, notes};
  } catch (e) { result.page = {error: String(e).slice(0, 300)}; }

  const plan = [
    ['I RJJJ 2026-12-01 day', {inorout: 'I', airport: 'RJJJ', from: '2026-12-01T00:00', to: '2026-12-02T00:00'}],
    ['I RJJJ 2025-12-01 day', {inorout: 'I', airport: 'RJJJ', from: '2025-12-01T00:00', to: '2025-12-02T00:00'}],
    ['I RJJJ 2024-12-01 day', {inorout: 'I', airport: 'RJJJ', from: '2024-12-01T00:00', to: '2024-12-02T00:00'}],
    ['I RJJJ 2023-12-01 day', {inorout: 'I', airport: 'RJJJ', from: '2023-12-01T00:00', to: '2023-12-02T00:00'}],
    ['I RJJJ 2021-12-01 day', {inorout: 'I', airport: 'RJJJ', from: '2021-12-01T00:00', to: '2021-12-02T00:00'}],
    ['I many 2025-06-01 day', {inorout: 'I', airport: 'RCAA,ZKKP,ZBPE,ZSHA,ZGZU,UHHH,RPHI,RJTT,ZJSA', from: '2025-06-01T00:00', to: '2025-06-02T00:00'}],
    ['I FIR ZSHA 2025-06-01 day', {inorout: 'I', fir: 'ZSHA', from: '2025-06-01T00:00', to: '2025-06-02T00:00'}],
    ['I RJJJ 2025-01 month', {inorout: 'I', airport: 'RJJJ', from: '2025-01-01T00:00', to: '2025-02-01T00:00'}],
    ['I all-airports 2025-06-01 6h', {inorout: 'I', from: '2025-06-01T00:00', to: '2025-06-01T06:00'}],
    ['D RKRR 2024-12-01 day', {inorout: 'D', airport: 'RKRR', from: '2024-12-01T00:00', to: '2024-12-02T00:00'}],
  ];
  for (const [label, p] of plan) {
    await sleep(10000);
    await search(label, p);
    const last = result.searches.at(-1);
    if (last.status === 403 || last.status === 429) break;
  }
}
writeFileSync(out, JSON.stringify(result, null, 1));
console.log(JSON.stringify({allowed: result.allowed, robots: result.robots?.status, searches: result.searches.map((s) => [s.label, s.status, s.total, s.rows, s.issueMin, s.issueMax])}, null, 1));
