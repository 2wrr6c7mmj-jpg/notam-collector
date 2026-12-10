// Past aviation NOTAMs from the Korean AIM NOTAM search (aim.koca.go.kr,
// "SEARCH(ALL)": NOTAMs by issue time, including ended and cancelled ones,
// with the full ICAO text). Pure helpers; the network loop is backfill.mjs.
//
// Checked on 2026-12-10 from GitHub Actions: robots.txt only restricts
// Googlebot; the search keeps about 3 years (oldest 2023-12-11, being
// removed while read); at most 20 locations per request; 100 rows per page
// with a `Total`; the international set ("I") holds Japan, China, Taiwan, Russia,
// Philippines and Korea locations.
import {readFileSync} from 'node:fs';
import {gzipSync, gunzipSync} from 'node:zlib';

export const BASE = 'https://aim.koca.go.kr';
export const SEARCH_URL = `${BASE}/xNotam/searchAllNotam.do`;
export const USER_AGENT = 'notam-archive';
export const MAX_LOCATIONS = 20;
export const ROWS_PER_PAGE = 100;
export const MAX_PAGES = 60;

/** The collector's NOTAM locations (site/lib/locations.ts), in its order. */
export function collectorCodes(file = new URL('../site/lib/locations.ts', import.meta.url)) {
  const text = readFileSync(file, 'utf8');
  const codes = [];
  for (const m of text.matchAll(/codes:\s*\[([^\]]*)\]/g))
    for (const c of m[1].matchAll(/"([A-Z]{4})"/g)) codes.push(c[1]);
  if (!codes.length) throw new Error('No location codes found in locations.ts');
  return [...new Set(codes)];
}

/** Codes in groups of at most MAX_LOCATIONS. */
export function groupsOf(codes, size = MAX_LOCATIONS) {
  const out = [];
  for (let i = 0; i < codes.length; i += size) out.push(codes.slice(i, i + size));
  return out;
}

/** Form body for one page of one UTC day: issued from the day's 00:00 to the
 * next day's 00:00 (the probes used this window; whether its end is inclusive
 * is not known, so a row issued at the next 00:00 is left to the next day). */
export function searchBody({day, codes, page = 1, inorout = 'I'}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`Bad day ${day}`);
  if (!codes.length || codes.length > MAX_LOCATIONS) throw new Error('Need 1 to 20 locations');
  return new URLSearchParams({
    sch_inorout: inorout, sch_airport: codes.join(','), sch_fir: '',
    sch_from_date: day, sch_from_time: '0000', sch_to_date: nextDay(day), sch_to_time: '0000',
    sch_series: '', sch_notam_no: '', sch_qcode: '', sch_full_text: '', sch_select: '',
    sch_elevation_min: '', sch_elevation_max: '',
    // The page's grid (IBSheet, DoSearchPaging) sends the page as `ibpage`
    // with `onepagerow`; the source ignores ibsheetPageNo and answers 100 rows
    // a page whatever the size asked. Sent as the probe that paged sent it
    // (2026-12-10); the ibsheet* fields are kept from that request too.
    ibsheetPageNo: String(page), ibsheetRowPerPage: String(ROWS_PER_PAGE),
    ibpage: String(page), onepagerow: String(ROWS_PER_PAGE),
  });
}

export const searchHeaders = {
  'user-agent': USER_AGENT,
  'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
  accept: 'application/json, text/javascript, */*; q=0.01',
  'x-requested-with': 'XMLHttpRequest',
  referer: `${BASE}/xNotam/index.do?type=search&language=en_US`,
  origin: BASE,
};

const FIELDS = ['SEQ', 'AIS_TYPE', 'SERIES', 'NOTAM_NO', 'LOCATION', 'FIR', 'QCODE', 'ISSUE_TIME', 'EFFECTIVESTART', 'EFFECTIVEEND', 'ECODE', 'FULL_TEXT'];

/** {total, rows} from a response body, or throws with a short reason. */
export function parsePage(text) {
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`not JSON: ${String(text).slice(0, 80)}`); }
  const rows = body?.DATA;
  const total = Number(body?.Total);
  if (!Array.isArray(rows) || !Number.isSafeInteger(total) || total < 0) throw new Error(`unexpected shape: ${Object.keys(body || {}).join(',').slice(0, 80)}`);
  return {total, rows: rows.map(row)};
}

/** One stored row: the source's own fields, as strings, nothing added. */
export function row(raw) {
  const out = {};
  for (const k of FIELDS) out[k] = raw?.[k] == null ? '' : String(raw[k]);
  if (!/^\d+$/.test(out.SEQ)) throw new Error('row without SEQ');
  if (!out.FULL_TEXT.trim()) throw new Error(`row ${out.SEQ} without text`);
  return out;
}

/** ISSUE_TIME (yyMMddHHmm, UTC) to ISO, or null. */
export function issueIso(value) {
  const m = String(value || '').match(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  return m ? `20${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00Z` : null;
}

/** Rows of one day, deduplicated by SEQ and sorted by it. A row issued at
 * the next day's 00:00 (the window's end) is left out; it belongs to the next
 * day. Any other row issued outside the day is refused. */
export function dayRows(day, rows) {
  const bySeq = new Map(), edge = `${nextDay(day)}T00:00:00Z`;
  for (const r of rows) {
    const iso = issueIso(r.ISSUE_TIME);
    if (iso === edge) continue;
    if (!iso || iso.slice(0, 10) !== day) throw new Error(`row ${r.SEQ} issued ${r.ISSUE_TIME}, not on ${day}`);
    bySeq.set(r.SEQ, r);
  }
  return [...bySeq.values()].sort((a, b) => (BigInt(a.SEQ) < BigInt(b.SEQ) ? -1 : BigInt(a.SEQ) > BigInt(b.SEQ) ? 1 : 0));
}

/** The rows issued at the next day's 00:00 (left out of this day). */
export function edgeRows(day, rows) {
  const edge = `${nextDay(day)}T00:00:00Z`;
  return rows.filter((r) => issueIso(r.ISSUE_TIME) === edge);
}

export const dayPath = (day) => `v1/aviation/${day.slice(0, 4)}/${day.slice(5, 7)}/${day.slice(8, 10)}.ndjson.gz`;
export const packDay = (rows) => gzipSync(Buffer.from(rows.map((r) => JSON.stringify(r) + '\n').join(''), 'utf8'), {level: 9});
export const unpackDay = (buf) => gunzipSync(buf).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

export function nextDay(day) {
  const t = Date.parse(day + 'T00:00:00Z') + 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

/** robots.txt allows `path` for a crawler named `agent` (groups for "*" or
 * the agent; `*` and a closing `$` in rules; the longest matching rule wins;
 * Allow wins a tie). Matching ignores case, which errs toward disallowing. */
export function robotsAllows(text, path, agent = USER_AGENT) {
  const groups = [];
  let cur = null, inRules = false;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'user-agent') {
      if (!cur || inRules) { cur = {agents: [], rules: []}; groups.push(cur); inRules = false; }
      cur.agents.push(val.toLowerCase());
    } else if ((key === 'allow' || key === 'disallow') && cur) {
      inRules = true;
      cur.rules.push({allow: key === 'allow', path: val});
    }
  }
  const matches = (rule) => {
    const anchored = rule.endsWith('$');
    const body = anchored ? rule.slice(0, -1) : rule;
    const re = new RegExp('^' + body.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + (anchored ? '$' : ''), 'i');
    return re.test(path);
  };
  const mine = groups.filter((g) => g.agents.some((a) => a !== '*' && agent.toLowerCase().includes(a)));
  const apply = mine.length ? mine : groups.filter((g) => g.agents.includes('*'));
  let best = null;
  for (const g of apply)
    for (const r of g.rules) {
      if (!r.path || !matches(r.path)) continue;
      if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
    }
  return !best || best.allow;
}
