// Read-only probe: does the FAA NMS-API (the collector's own source) return
// past NOTAMs for a date range? Uses the collector's secrets in-process; the
// output holds counts, dates and short error texts only (secrets redacted).
import {writeFileSync} from 'node:fs';
const AUTH_URL = 'https://api-nms.aim.faa.gov/v1/auth/token';
const API_URL = 'https://api-nms.aim.faa.gov/nmsapi';
const id = process.env.FAA_NMS_CLIENT_ID, secret = process.env.FAA_NMS_CLIENT_SECRET;
const out = process.argv[2] || 'faa-probe.json';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let tokenValue = '';
const clean = (t) => { let s = String(t ?? ''); for (const v of [id, secret, tokenValue]) if (v && v.length >= 6) s = s.split(v).join('[REDACTED]'); return s.slice(0, 400); };
const result = {at: new Date().toISOString(), tests: []};
try {
  const r = await fetch(AUTH_URL, {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25000),
    headers: {Authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json'},
    body: 'grant_type=client_credentials'});
  const b = await r.json();
  tokenValue = b.access_token || '';
  result.auth = r.status;
} catch (e) { result.auth = clean(e); }

function features(body) {
  if (Array.isArray(body?.data?.geojson)) return body.data.geojson;
  if (Array.isArray(body?.data?.geojson?.features)) return body.data.geojson.features;
  if (Array.isArray(body?.features)) return body.features;
  return null;
}
async function test(label, path, params) {
  const url = new URL(API_URL + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const rec = {label, path, params};
  try {
    const r = await fetch(url, {redirect: 'manual', signal: AbortSignal.timeout(40000),
      headers: {Authorization: 'Bearer ' + tokenValue, nmsResponseFormat: 'GEOJSON', Accept: 'application/json'}});
    rec.status = r.status;
    const t = await r.text();
    rec.bytes = t.length;
    let b; try { b = JSON.parse(t); } catch { rec.head = clean(t.slice(0, 400)); }
    if (b) {
      rec.topKeys = Object.keys(b); rec.dataKeys = b.data && typeof b.data === 'object' ? Object.keys(b.data) : null;
      rec.totalPages = b?.data?.totalPages ?? b?.totalPages ?? null; rec.totalCount = b?.data?.totalCount ?? b?.totalCount ?? null;
      const f = features(b);
      if (!f) rec.body = clean(JSON.stringify(b).slice(0, 400));
      else {
        rec.count = f.length;
        const n = f.map((x) => x?.properties?.coreNOTAMData?.notam || {});
        const iss = n.map((x) => x.issued).filter(Boolean).sort();
        const ends = n.map((x) => x.effectiveEnd).filter((x) => x && x !== 'PERM').sort();
        rec.issuedMin = iss[0]; rec.issuedMax = iss.at(-1); rec.endMin = ends[0]; rec.endMax = ends.at(-1);
        rec.expiredBeforeNow = ends.filter((x) => Date.parse(x) < Date.now()).length;
        rec.locations = [...new Set(n.map((x) => x.icaoLocation || x.location))].slice(0, 10);
        rec.sample = n.slice(0, 2).map((x) => ({number: x.number, series: x.series, issued: x.issued, effectiveStart: x.effectiveStart, effectiveEnd: x.effectiveEnd, text: String(x.text || '').slice(0, 200)}));
      }
    }
  } catch (e) { rec.error = clean(e); }
  result.tests.push(rec);
}
if (tokenValue) {
  const T = [
    ['baseline RJJJ', '/v1/notams', {location: 'RJJJ'}],
    ['effective 2026-11-20 day', '/v1/notams', {location: 'RJJJ', effectiveStartDate: '2026-11-20T00:00:00Z', effectiveEndDate: '2026-11-21T00:00:00Z'}],
    ['effective 2025-06-01 day', '/v1/notams', {location: 'RJJJ', effectiveStartDate: '2025-06-01T00:00:00Z', effectiveEndDate: '2025-06-02T00:00:00Z'}],
    ['effective 2024-12-01 day', '/v1/notams', {location: 'RJJJ', effectiveStartDate: '2024-12-01T00:00:00Z', effectiveEndDate: '2024-12-02T00:00:00Z'}],
    ['effective date-only 2025-06-01', '/v1/notams', {location: 'RJJJ', effectiveStartDate: '2025-06-01', effectiveEndDate: '2025-06-02'}],
    ['lastUpdated 2026-12-09', '/v1/notams', {location: 'RJJJ', lastUpdatedDate: '2026-12-09T00:00:00Z'}],
    ['lastUpdated 2025-06-01', '/v1/notams', {location: 'RJJJ', lastUpdatedDate: '2025-06-01T00:00:00Z'}],
    ['notamNumber old', '/v1/notams', {location: 'RJJJ', notamNumber: 'J1000/25'}],
    ['checklist RJJJ', '/v1/notams/checklist', {location: 'RJJJ'}],
  ];
  for (const [l, p, q] of T) { await test(l, p, q); await sleep(2100); }
}
writeFileSync(out, JSON.stringify(result, null, 1));
console.log(JSON.stringify(result.tests.map((t) => [t.label, t.status, t.count, t.issuedMin, t.issuedMax, t.expiredBeforeNow, t.body || t.head || t.error]), null, 1));
