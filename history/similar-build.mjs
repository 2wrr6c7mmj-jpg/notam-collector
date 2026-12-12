#!/usr/bin/env node
// Writes the similar-warnings index (README "Similar past warnings") into a
// checkout of the `similar` branch, from checkouts of history-compiled (past
// aviation items), history-navwarn (past China MSA warnings) and archive (the
// published snapshots since 2026-12-02).
//
//   node --no-warnings --experimental-transform-types --import ./runtime/register.mjs \
//     history/similar-build.mjs --out <similar> [--compiled <dir>] [--navwarn <dir>] \
//     [--archive <dir>] [--now <ISO>] [--summary <file>] [--collector <sha>]
//
// Rows go to the cells of a grid by the area they cover: rows before the
// first day of the current UTC month to v1/<domain>/<layer>/<lat>_<lon>.json.gz,
// later rows to v1/<domain>/live/<layer>/<lat>_<lon>.json.gz. The first
// change only when a month ends or a past source gains rows; a day's new
// warnings rewrite only the live cells they fall in, so the branch grows
// slowly. Rows taken from the snapshots of a finished month are kept in
// v1/src/archive/YYYY-MM.ndjson.gz and not rebuilt again. Output is the same
// for the same inputs and --now (rows sorted, gzip without a time stamp).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {rebuild} from '../archive/store.mjs';
import {
  SCHEMA, ROW_VERSION, LAYERS, MAX_DIM, DOMAINS,
  aviationRow, maritimeRow, navwarnRow, dedupe, partition, monthStart, rowKey,
} from './similar.mjs';

const walk = (dir, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
};
const gzLines = file => zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean);
const gz = text => zlib.gzipSync(Buffer.from(text, 'utf8'), {level: 9});
const iso = s => new Date(s * 1000).toISOString();

export function compiledRows(dir) {
  const rows = {aviation: [], maritime: []};
  for (const file of walk(path.join(dir, 'v1', 'items')).filter(f => f.endsWith('.ndjson.gz')))
    for (const line of gzLines(file)) {
      const row = aviationRow(JSON.parse(line).item);
      if (row) rows.aviation.push(row);
    }
  return rows;
}

export function navwarnRows(dir) {
  const rows = {aviation: [], maritime: []};
  for (const file of walk(path.join(dir, 'v1', 'china-msa')).filter(f => f.endsWith('.ndjson.gz')))
    for (const line of gzLines(file)) {
      const row = navwarnRow(JSON.parse(line));
      if (row) rows.maritime.push(row);
    }
  return rows;
}

/** Points of the archive, oldest first, by UTC month "YYYY/MM". */
export function archivePoints(dir) {
  const byMonth = new Map();
  for (const file of walk(path.join(dir, 'v1', 'index')).filter(f => /\/\d{4}\/\d{2}\/\d{2}\.json$/.test(f)))
    for (const p of JSON.parse(fs.readFileSync(file, 'utf8')).points || []) {
      const month = p.buildAt.slice(0, 7).replace('-', '/');
      (byMonth.get(month) || byMonth.set(month, []).get(month)).push(p);
    }
  for (const list of byMonth.values()) list.sort((a, b) => (a.buildAt < b.buildAt ? -1 : 1));
  return byMonth;
}

function rowsOfPoints(dir, points) {
  const rows = {aviation: [], maritime: []}, seen = new Map();
  for (const p of points) {
    const snapshot = JSON.parse(rebuild(dir, p.point).bytes.toString('utf8'));
    const at = Date.parse(p.buildAt);
    for (const item of snapshot.maritime?.items || []) {
      const k = `${item?.sourceCountry || ''}|${item?.id}`;
      if (!seen.has(k)) seen.set(k, at);
    }
    for (const item of snapshot.aviation?.items || []) {
      const row = aviationRow(item);
      if (row) rows.aviation.push(row);
    }
    for (const item of snapshot.maritime?.items || []) {
      const row = maritimeRow(item, seen.get(`${item?.sourceCountry || ''}|${item?.id}`));
      if (row) rows.maritime.push(row);
    }
  }
  // Newest point first, so a warning keeps its latest compiled form.
  for (const d of DOMAINS) rows[d] = dedupe(d, rows[d].reverse());
  return rows;
}

function readMonthCache(file) {
  if (!fs.existsSync(file)) return null;
  const lines = gzLines(file);
  if (JSON.parse(lines[0] || '{}').v !== ROW_VERSION) return null;
  const rows = {aviation: [], maritime: []};
  for (const line of lines.slice(1)) {
    const {d, r} = JSON.parse(line);
    if (rows[d]) rows[d].push(r);
  }
  return rows;
}
const monthCacheText = rows =>
  [JSON.stringify({v: ROW_VERSION}), ...DOMAINS.flatMap(d => rows[d].map(r => JSON.stringify({d, r})))].join('\n') + '\n';

/** Rows of the archive: finished months from the cache (written once), the current month rebuilt. */
export function archiveRows(dir, out, now, log = () => {}) {
  const current = new Date(monthStart(now)).toISOString().slice(0, 7).replace('-', '/');
  const rows = {aviation: [], maritime: []}, written = [];
  for (const [month, points] of [...archivePoints(dir)].sort((a, b) => (a[0] < b[0] ? 1 : -1))) {
    const cache = path.join(out, 'v1', 'src', 'archive', `${month.replace('/', '-')}.ndjson.gz`);
    let got = month < current ? readMonthCache(cache) : null;
    if (!got) {
      log(`archive ${month}: rebuilding ${points.length} points`);
      got = rowsOfPoints(dir, points);
      if (month < current) {
        fs.mkdirSync(path.dirname(cache), {recursive: true});
        fs.writeFileSync(cache, gz(monthCacheText(got)));
        written.push(path.relative(out, cache));
      }
    }
    for (const d of DOMAINS) rows[d].push(...got[d]);
  }
  // A warning listed in several months keeps its newest form and its earliest date.
  for (const d of DOMAINS) {
    const earliest = new Map();
    for (const r of rows[d]) {
      const k = rowKey(d, r);
      earliest.set(k, Math.min(earliest.get(k) ?? Infinity, r.a));
    }
    rows[d] = rows[d].map(r => (earliest.get(rowKey(d, r)) < r.a ? {...r, a: earliest.get(rowKey(d, r))} : r));
  }
  return {rows, written};
}

function writeIfChanged(file, bytes) {
  if (fs.existsSync(file) && fs.readFileSync(file).equals(bytes)) return false;
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, bytes);
  return true;
}

/** Writes v1/ from rows per domain (newest source first); returns the manifest. */
export function writeIndex(out, rowsByDomain, {now, sources = {}, collector = null}) {
  const frozenBefore = Math.floor(monthStart(now) / 1000);
  const manifest = {
    schema: SCHEMA,
    rowVersion: ROW_VERSION,
    builtAt: new Date(now).toISOString(),
    frozenBefore: iso(frozenBefore),
    layers: LAYERS,
    maxDim: MAX_DIM,
    paths: {cell: '{domain}/{layer}/{cell}.json.gz', live: '{domain}/live/{layer}/{cell}.json.gz'},
    collector,
    sources,
    domains: {},
  };
  for (const domain of DOMAINS) {
    const rows = dedupe(domain, rowsByDomain[domain] || []);
    const {cells, live} = partition(domain, rows, frozenBefore);
    const keep = new Set();
    let changed = 0, liveRows = 0;
    for (const [base, map] of [[domain, cells], [`${domain}/live`, live]])
      for (const [key, list] of map) {
        const rel = `${base}/${key}.json.gz`;
        keep.add(rel);
        if (writeIfChanged(path.join(out, 'v1', rel), gz(JSON.stringify({v: ROW_VERSION, rows: list})))) changed++;
      }
    for (const layer of Object.keys(LAYERS))
      for (const dir of [path.join(out, 'v1', domain, layer), path.join(out, 'v1', domain, 'live', layer)])
        for (const file of walk(dir)) {
          const rel = path.relative(path.join(out, 'v1'), file).split(path.sep).join('/');
          if (!keep.has(rel)) fs.rmSync(file);
        }
    for (const r of rows) if (r.a >= frozenBefore) liveRows++;
    const times = rows.map(r => r.a);
    manifest.domains[domain] = {
      rows: rows.length,
      cells: cells.size,
      live: liveRows,
      liveCells: live.size,
      changedCells: changed,
      oldest: times.length ? iso(Math.min(...times)) : null,
      newest: times.length ? iso(Math.max(...times)) : null,
    };
  }
  fs.writeFileSync(path.join(out, 'v1', 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n');
  return manifest;
}

const readJson = file => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null);

function main() {
  const {values} = parseArgs({
    options: {
      out: {type: 'string'}, compiled: {type: 'string'}, navwarn: {type: 'string'}, archive: {type: 'string'},
      now: {type: 'string'}, summary: {type: 'string'}, collector: {type: 'string'},
    },
  });
  if (!values.out) throw new Error('--out is required');
  const now = values.now ? Date.parse(values.now) : Date.now();
  if (!Number.isFinite(now)) throw new Error('bad --now');
  const log = s => console.log(s);
  const all = {aviation: [], maritime: []}, sources = {};
  // Newest source first: dedupe keeps the first row of a warning.
  if (values.archive) {
    const {rows, written} = archiveRows(values.archive, values.out, now, log);
    for (const d of DOMAINS) all[d].push(...rows[d]);
    sources.archive = {latest: readJson(path.join(values.archive, 'v1', 'latest.json'))?.buildAt || null, monthsWritten: written};
  }
  if (values.compiled) {
    const rows = compiledRows(values.compiled);
    for (const d of DOMAINS) all[d].push(...rows[d]);
    const m = readJson(path.join(values.compiled, 'v1', 'manifest.json'));
    sources.compiled = {items: m?.items ?? null, compilerRevision: m?.compilerRevision ?? null};
  }
  if (values.navwarn) {
    const rows = navwarnRows(values.navwarn);
    for (const d of DOMAINS) all[d].push(...rows[d]);
    const s = readJson(path.join(values.navwarn, 'v1', 'state.json'));
    sources.navwarn = {next: s?.next ?? null, done: s?.done ?? null};
  }
  const manifest = writeIndex(values.out, all, {now, sources, collector: values.collector || null});
  const lines = DOMAINS.map(d => {
    const m = manifest.domains[d];
    return `${d}: ${m.rows} rows (${m.oldest} … ${m.newest}), ${m.cells} cells, ${m.live} live rows in ${m.liveCells} cells, ${m.changedCells} files changed`;
  });
  for (const l of lines) log(l);
  if (values.summary) fs.appendFileSync(values.summary, ['### Similar past warnings', '', ...lines.map(l => `- ${l}`), ''].join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
