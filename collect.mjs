// One collection cycle, equivalent to the Sites /api/update sequence:
//   NOTAM codes two at a time (2.1 s apart), then each maritime source
//   two at a time, then public payloads identical to the Sites GET APIs.
// State lives in a SQLite file (the D1 schema); failures keep the last
// successful record exactly as the Sites stores do.
//
//   node --experimental-transform-types --import ./runtime/register.mjs collect.mjs \
//        --db state/notam.sqlite --out public [--only-notam|--only-nav] [--codes RJTT,RJJJ] [--sources ln,tj]
import {mkdirSync, writeFileSync, renameSync} from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {D1Shim} from './runtime/d1.mjs';
import {RELAY_URL, faaRelayFetcher, faaDiagnostics} from './runtime/faa.mjs';
import {batchCodes} from './site/lib/locations.ts';
import {addedCodes} from './site/lib/added-locations.ts';
import {LATE_LIMIT, collectAviation, retryAviation, aviationState, readableRecords} from './tools/collect-aviation.mjs';
import {navSources} from './site/lib/nav-sources.ts';
import {codePayload, readCodeRecords, refreshCode} from './site/lib/nms-store.ts';
import {navPayload, refreshNavSource, finishPendingHydropac} from './site/lib/nav-store.ts';
import {readHydropacMirror} from './tools/hydropac-mirror.mjs';
import {collectPacific, pacificCodes, pacificPayload} from './pacific.mjs';

const {values: args} = parseArgs({options: {
  db: {type: 'string', default: 'state/notam.sqlite'},
  out: {type: 'string', default: 'public'},
  'only-notam': {type: 'boolean', default: false},
  'only-nav': {type: 'boolean', default: false},
  'export-only': {type: 'boolean', default: false},
  codes: {type: 'string'},
  sources: {type: 'string'},
  'deadline-minutes': {type: 'string', default: '50'},
  // Directory holding the scheduled job's copy of the HYDROPAC list, used only when direct reads fail.
  'hydropac-mirror': {type: 'string'},
}});

const started = Date.now(), deadline = started + Number(args['deadline-minutes']) * 60000;
const log = (event, detail = {}) => console.log(JSON.stringify({t: new Date().toISOString(), event, ...detail}));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// What HYDROPAC's failed requests in this collection answered; for this report only, never the public data.
const hydropacDiagnostics = record => {
  const failures = (record?.hydropacFailures || []).filter(f => f.at >= started);
  return failures.length ? {failures} : {};
};

mkdirSync(path.dirname(args.db), {recursive: true});
const DB = new D1Shim(args.db);
DB.migrate(new URL('./site/drizzle/', import.meta.url).pathname);
const env = {DB, NMS_RELAY_URL: RELAY_URL, NMS_RELAY_SECRET: 'in-process'};
const fetcher = faaRelayFetcher();

const pick = (list, csv) => csv ? list.filter(x => csv.split(',').includes(x)) : list;
const report = {startedAt: started, notam: {}, nav: {}, network: {}};

// Network diagnostics: the Sites code reports only "fetch failed". Record the
// underlying cause per host (DNS, reset, timeout, TLS, HTTP status) so a block
// by a source can be told apart from a transient fault. URLs and secrets are
// not recorded, only host names and error codes.
const baseFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  let host = 'unknown';
  try { host = new URL(input instanceof Request ? input.url : String(input)).host; } catch {}
  const entry = report.network[host] ??= {requests: 0, ok: 0, status: {}, errors: {}};
  entry.requests++;
  const t0 = Date.now();
  try {
    const response = await baseFetch(input, init);
    if (response.ok) entry.ok++; else entry.status[response.status] = (entry.status[response.status] || 0) + 1;
    return response;
  } catch (error) {
    const cause = error?.cause?.code || error?.cause?.name || error?.name || 'Error';
    const key = `${cause}${Date.now() - t0 > 20000 ? ' (slow)' : ''}`;
    entry.errors[key] = (entry.errors[key] || 0) + 1;
    throw error;
  }
};

// Every location is published; MORE_LOCATIONS=off only stops asking FAA for the added ones
// (the three Pacific ones are still asked for: nms-pacific.json is made from them).
const allCodes = [...batchCodes, ...addedCodes];
const asked = process.env.MORE_LOCATIONS === 'off' ? [...batchCodes, ...pacificCodes] : allCodes;
const wantsAviation = !args['export-only'] && !args['only-nav'], codes = pick(asked, args.codes);
const aviation = {refresh: code => refreshCode(env, code, fetcher, true), report: report.notam, deadline, pause, log};
const faaStopped = wantsAviation && await collectAviation(codes.filter(code => batchCodes.includes(code)), aviation);

if (!args['export-only'] && !args['only-notam']) {
  const ids = pick(navSources.map(s => s.id), args.sources);
  let cursor = 0;
  await Promise.all([0, 1].map(async () => {
    while (cursor < ids.length && Date.now() < deadline) {
      const id = ids[cursor++];
      try {
        const result = await refreshNavSource(DB, id, globalThis.fetch, true);
        const s = result.status;
        report.nav[id] = {state: s.state, count: s.count, fetchedAt: s.fetchedAt, detail: s.state === 'ok' ? undefined : s.detail, ...hydropacDiagnostics(result)};
      } catch (error) { report.nav[id] = {state: 'exception', detail: String(error?.message || error).slice(0, 200)}; }
      log('nav', {id, ...report.nav[id]});
    }
  }));
  // HYDROPAC's second request waits until every other source is done (and
  // five minutes after its first), so a brief DNS failure can clear.
  if (ids.includes('nga-hydropac')) {
    try {
      const result = await finishPendingHydropac(DB, globalThis.fetch, {deadline, mirror: readHydropacMirror(args['hydropac-mirror'])});
      if (result) {
        const s = result.status;
        report.nav['nga-hydropac'] = {state: s.state, count: s.count, fetchedAt: s.fetchedAt, detail: s.state === 'ok' ? undefined : s.detail, ...(result.hydropac?.via ? {via: result.hydropac.via} : {}), ...hydropacDiagnostics(result)};
        log('nav-retry', {id: 'nga-hydropac', ...report.nav['nga-hydropac']});
      }
    } catch (error) { log('nav-retry', {id: 'nga-hydropac', state: 'exception', detail: String(error?.message || error).slice(0, 200)}); }
  }
}

// The added locations come after the maritime sources, and with the second tries take at most LATE_LIMIT.
if (wantsAviation) {
  const late = {...aviation, deadline: Math.min(deadline, Date.now() + LATE_LIMIT)};
  if (!faaStopped) {
    if (pacificCodes.every(code => codes.includes(code))) {
      // Once the limit has passed, a location still being read asks for no further page (the process would wait for it).
      let over = false;
      const pages = faaRelayFetcher((...request) => over ? Promise.reject(new Error('deadline')) : globalThis.fetch(...request));
      report.pacific = await collectPacific(env, pages, {pause, deadline: late.deadline, log});
      over = true;
      await pause(2100);
      Object.assign(report.notam, report.pacific);
    }
    await collectAviation(codes.filter(code => !batchCodes.includes(code) && !report.notam[code]), late);
  }
  // FAA refuses its token now and then (2026-12-22 22:37Z: HTTP 403 for one whole collection): ask again for what is missing.
  await retryAviation(codes, late);
  report.aviation = aviationState(codes, report.notam);
  log('aviation', report.aviation);
}

// Public payloads: byte-for-byte the same shape the Sites GET handlers return.
mkdirSync(path.join(args.out, 'api'), {recursive: true});
const write = (name, value) => {
  const file = path.join(args.out, 'api', name), text = JSON.stringify(value);
  writeFileSync(file + '.tmp', text); renameSync(file + '.tmp', file);
  return {file: name, bytes: text.length, sha256: createHash('sha256').update(text).digest('hex')};
};
const records = readableRecords([...await readCodeRecords(DB, batchCodes), ...await readCodeRecords(DB, addedCodes)], addedCodes, codePayload, log);
const nms = codePayload(records);
const [nav, navSummary] = await Promise.all([navPayload(DB), navPayload(DB, undefined, {summaryOnly: true})]);
const files = [
  write('nms.json', nms),
  write('nav-warnings.json', nav),
  write('update.json', {codes: allCodes, sourceIds: navSources.map(s => s.id),
    notam: {statuses: nms.statuses, count: nms.items.length, fetchedAt: nms.fetchedAt},
    nav: {sources: navSummary.sources, count: navSummary.items.length, checkedAt: navSummary.checkedAt, fetchedAt: navSummary.fetchedAt},
    refreshMinutes: 120}),
];
// Not part of the Sites API (pacific.mjs): read by observatory-data only. Whatever fails here, the files above are published.
try { files.push(write('nms-pacific.json', await pacificPayload(DB))); }
catch (error) { report.pacificFile = {error: String(error?.message || error).slice(0, 200)}; log('pacific-file', report.pacificFile); }
report.finishedAt = Date.now(); report.files = files; report.faa = faaDiagnostics;
report.totals = {notam: nms.items.length, nav: nav.items.length,
  notamErrors: Object.values(report.notam).filter(r => r.error).length,
  navErrors: Object.values(report.nav).filter(r => r.state !== 'ok').length};
writeFileSync(path.join(args.out, 'collection-report.json'), JSON.stringify(report, null, 1));
log('done', {seconds: Math.round((report.finishedAt - started) / 1000), ...report.totals});
DB.close();
