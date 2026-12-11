// How close the replayed source items come to what NOTAM Watch published
// (README "Past NOTAMs", design C3). For each of the archive's first points
// (the published aviation tab, archive branch), the rows of the history
// branch are replayed at the same time with replayAt (replay-src.mjs) and the
// two sets of items are compared per notice (location|id):
//
//   - notices on one side only, each with the likeliest reason;
//   - notices on both sides whose text or times differ;
//   - notices on both sides whose shapes differ.
//
// The archive holds compiled items and the replay source items (the
// compiler is private). The fields the compiler leaves as the source item had
// them are compared as they are: id, location, text, issued, start, end,
// permanent, cancelled (all equal for the 3,384 items of the `data` branch's
// nms.json of 2026-12-11 against the archive's point of the same items).
// `purpose` and `shapes` are the compiler's: purpose is not compared, shapes
// are, as a hint (the same source items with the FAA geometry taken off gave
// the published shapes for 3,308 of the 3,384; the rest are the compiler's
// changes or the FAA geometry it kept, provenance "provider").
//
// The archive's lists were fetched before the point was built (about two
// hours before the first point): by default each location is replayed at
// its own fetchedAt (aviation.statuses), `--time build` replays every
// location at the point's buildAt. Only reads; writes nothing.
//
//   node --no-warnings --experimental-transform-types --import ./runtime/register.mjs \
//     history/replay-overlap.mjs --history <history checkout> --archive <archive checkout> \
//     [--at <ISO>]... [--time fetched|build] [--rule <name>=<value>]... [--try <name>=<value>[,...] | --try all]... [--examples <n>]
//
// Without --at, every archive point the history branch is read far enough for
// (buildAt + PART_WINDOW_MS before 00:00 after the last day read). --rule sets
// the rules compared in full; each --try is one more set (the --rule set with
// those entries changed), and `--try all` adds every other value of each
// rule with a fixed set of values, one at a time. The variants are ranked by
// how many notices differ (one side only, another id, or text and times).
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {RULES, REPLAY_SOURCE, PART_WINDOW_MS, buildIndex, checkRules, parseRule, readHistoryRows, recordsAt, replayAt, rowFacts} from './replay-src.mjs';
import {missingDays} from './replay-plan.mjs';
import {codePayload} from '../site/lib/nms-store.ts';
import {batchCodes} from '../site/lib/locations.ts';
import {ROOT, pointAt, rebuild} from '../archive/store.mjs';

const HOUR = 3600000, DAY = 24 * HOUR;
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : ms === Infinity ? 'never' : null);

/** The fields of an item compared as they are (the compiler keeps them). */
export const FIELDS = ['text', 'issued', 'start', 'end', 'permanent', 'cancelled'];
/** A notice issued this long before the time it is compared at may not be on
 * the FAA list yet. */
export const RECENT_MS = 2 * HOUR;

/** The values of rules with a fixed set of values (for `--try all`). */
export const RULE_VALUES = Object.freeze({estAfterEnd: ['keep', 'end'], multipart: ['merge', 'separate'], letterless: ['drop', 'keep']});

const keyOf = (item) => `${item.location}|${item.id}`;
const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const qcode = (text) => String(text || '').toUpperCase().match(/Q\)\s*[A-Z]{4}\/(Q[A-Z]{4})/)?.[1] ?? null;
const baseNumber = (id) => String(id || '').match(/^([A-Z]?\d{4}\/\d{2})/)?.[1] ?? null;
const kindOf = (text) => String(text || '').toUpperCase().match(/NOTAM([NRC])\b/)?.[1] ?? null;
const add = (counts, k, n = 1) => { counts[k] = (counts[k] || 0) + n; };
/** The locations an A) field names (`A)ZSHA ZBPE B)...` gives ZSHA, ZBPE). */
export function namedLocations(text) {
  const m = String(text || '').toUpperCase().match(/(?:^|\s)A\)\s*([^\r\n]*?)(?=\s+B\)|\r|\n|$)/);
  return m ? [...new Set(m[1].match(/\b[A-Z]{4}\b/g) || [])] : [];
}

/** A shape for comparison: kind, points and radius rounded to 1e-6 (about
 * 0.1 m); provenance and the compiler's flags left out. */
const round = (v) => Math.round(v * 1e6) / 1e6;
function shapeKey(shape) {
  const points = (shape?.points || []).map((p) => (Array.isArray(p) ? p.map(round) : p));
  return JSON.stringify([shape?.kind ?? null, points, Number.isFinite(shape?.radius) ? round(shape.radius) : null]);
}
const kinds = (shapes) => shapes.map((s) => s?.kind ?? '').sort().join(',');

/** How the shapes of a notice on both sides differ, or null when they are the
 * same. archive-provider: the published shapes keep the FAA geometry
 * (provenance "provider"), which the rows do not have. */
export function shapeDifference(archiveShapes = [], replayShapes = []) {
  const a = Array.isArray(archiveShapes) ? archiveShapes : [], r = Array.isArray(replayShapes) ? replayShapes : [];
  const same = a.length === r.length && a.map(shapeKey).sort().join('\n') === r.map(shapeKey).sort().join('\n');
  if (same) return null;
  if (a.some((s) => s?.provenance === 'provider')) return 'archive-provider';
  if (a.length && !r.length) return 'archive-only';
  if (!a.length && r.length) return 'replay-only';
  if (kinds(a) !== kinds(r)) return 'kinds';
  return 'points';
}

/** Where two texts first differ, with some text around it on each side. */
export function textDifference(a, b, around = 40) {
  a = String(a ?? ''); b = String(b ?? '');
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const from = Math.max(0, i - around);
  return {offset: i, archive: a.slice(from, i + around), replay: b.slice(from, i + around), whitespaceOnly: flat(a) === flat(b)};
}

/** The published aviation tab of an archive point: its items and, per
 * location, the time its list was fetched (locations not fetched, or fetched
 * with an error, are left out). */
export function archiveSide(snapshot) {
  const aviation = snapshot?.aviation;
  if (!aviation || !Array.isArray(aviation.items)) throw new Error('The archive point has no aviation items');
  const buildAt = Date.parse(snapshot.buildAt);
  if (!Number.isFinite(buildAt)) throw new Error('The archive point has no buildAt');
  const fetched = new Map(), skipped = [];
  for (const s of aviation.statuses || []) {
    if (Number.isFinite(s?.fetchedAt) && !s.error) fetched.set(s.code, s.fetchedAt);
    else skipped.push(s?.code);
  }
  return {buildAt, items: aviation.items, fetched, skipped};
}

/** What codePayload serves when each location is fetched at its own time
 * (Map code → ms): the records of recordsAt, one codePayload over them all.
 * With one time for every location this is replayAt. */
export function replayAtTimes(index, times) {
  const codes = [...times.keys()];
  const values = new Set(times.values());
  if (values.size === 1) return replayAt(index, [...values][0], codes);
  const records = codes.map((code) => recordsAt(index, times.get(code), [code])[0]);
  return {...codePayload(records, Math.max(...values)), source: REPLAY_SOURCE};
}

/** Rows and entries looked up by location and number, for the reasons. */
function lookups(index, rows) {
  const entries = new Map(), byNumber = new Map(), rowsBy = new Map();
  let elsewhere = null;
  const push = (map, k, v) => { if (!map.has(k)) map.set(k, []); map.get(k).push(v); };
  for (const e of index.entries) { push(entries, e.key, e); push(byNumber, `${e.location}|${e.number}`, e); }
  for (const row of rows) {
    const number = baseNumber(row?.NOTAM_NO) ?? baseNumber(String(row?.FULL_TEXT || '').match(/\(\s*([A-Z]?\d{4}\/\d{2})/)?.[1]);
    const location = String(row?.LOCATION || '').trim().toUpperCase();
    if (!number) continue;
    push(rowsBy, `${location}|${number}`, row);
    // The same NOTAM filed under another location: its A) names this one.
    for (const named of namedLocations(row?.FULL_TEXT)) if (named !== location) (elsewhere ??= new Set()).add(`${named}|${number}`);
  }
  return {entries, byNumber, rowsBy, elsewhere: elsewhere ?? new Set()};
}

/** Why a published notice is not in the replay at `at`. */
function archiveOnlyReason(item, at, look, history, rules) {
  const number = baseNumber(item.id);
  if (!number || !kindOf(item.text)) return 'not-notam';
  const list = look.entries.get(keyOf(item)) || [];
  const before = list.filter((e) => e.issued <= at);
  if (before.length) {
    const e = before.at(-1);
    if (e.removedAt <= at) return 'removed';
    if (e.listUntil <= at) return e.endKind === 'est' ? 'est-ended' : e.endKind === 'notamc' ? 'notamc-ended' : 'ended';
    return 'unexplained';
  }
  if (list.length) return 'issued-later';
  if ((look.byNumber.get(`${item.location}|${number}`) || []).length) return 'multipart';
  const rowsHere = look.rowsBy.get(`${item.location}|${number}`) || [];
  if (rowsHere.length) {
    const skips = {};
    for (const row of rowsHere) add(skips, rowFacts(row, rules).skip ?? 'kept');
    const [top] = Object.entries(skips).sort((x, y) => y[1] - x[1]);
    return `row-skipped:${top[0]}`;
  }
  if (look.elsewhere.has(`${item.location}|${number}`)) return 'other-location';
  if (Number.isFinite(item.issued) && item.issued < history.first) return 'before-history';
  if (Number.isFinite(item.issued) && history.missing.some(({from, to}) => item.issued >= from && item.issued < to)) return 'missing-day';
  if (qcode(item.text) === 'QKKKK') return 'qkkkk';
  return 'not-in-rows';
}

/** Why a replayed notice is not in the published list at `at`. */
function replayOnlyReason(item, at, look, published) {
  const e = (look.entries.get(keyOf(item)) || []).filter((x) => x.issued <= at).at(-1);
  const number = e?.number ?? baseNumber(item.id);
  if (e && (e.part || e.partCount)) return 'multipart';
  if (number && published.numbers.has(`${item.location}|${number}`)) return 'multipart';
  if (e?.kind === 'C' || kindOf(item.text) === 'C') return 'notamc';
  if (!/^[A-Z]/.test(item.id)) return 'letterless';
  if (e?.endKind === 'est' && e.end <= at) return 'est-past';
  if (Number.isFinite(item.start) && item.start > at) return 'not-started';
  if (Number.isFinite(item.issued) && at - item.issued < RECENT_MS) return 'recent';
  if (qcode(item.text) === 'QKKKK') return 'qkkkk';
  if (number && namedLocations(item.text).some((l) => l !== item.location && published.numbers.has(`${l}|${number}`))) return 'other-location';
  return 'other';
}

const brief = (item, at) => ({
  location: item.location, id: item.id, issued: iso(item.issued), start: iso(item.start),
  end: item.permanent ? 'PERM' : iso(item.end), at: iso(at),
});
const example = (bucket, k, value, n) => { const list = (bucket[k] ??= []); if (list.length < n) list.push(value); };

/** Compares the published items with the replayed ones.
 * times: Map location → the time it is compared at. */
export function compareItems({archive, replay, times, index, rows, history, rules = RULES, examples = 3, look = null}) {
  rules = checkRules(rules);
  look ??= lookups(index, rows);
  const codes = new Set(times.keys());
  const byKey = (items) => {
    const map = new Map();
    let duplicates = 0;
    for (const item of items) {
      if (!codes.has(item.location)) continue;
      if (map.has(keyOf(item))) duplicates++;
      else map.set(keyOf(item), item);
    }
    return {map, duplicates};
  };
  const A = byKey(archive), R = byKey(replay);
  const report = {
    archive: {items: A.map.size, duplicates: A.duplicates}, replay: {items: R.map.size, duplicates: R.duplicates}, both: 0,
    onlyArchive: {count: 0, reasons: {}, examples: {}}, onlyReplay: {count: 0, reasons: {}, examples: {}},
    otherId: {count: 0, examples: []},
    differ: {count: 0, fields: {}, examples: {}},
    shapes: {same: 0, differ: 0, reasons: {}, examples: {}, archiveProvider: 0},
  };
  // A notice under another id on the other side (same location, same text).
  const onlyA = [...A.map.values()].filter((i) => !R.map.has(keyOf(i)));
  const onlyR = [...R.map.values()].filter((i) => !A.map.has(keyOf(i)));
  const textsR = new Map();
  for (const r of onlyR) textsR.set(`${r.location}|${flat(r.text)}`, r);
  const paired = new Set();
  for (const a of onlyA) {
    const r = textsR.get(`${a.location}|${flat(a.text)}`);
    if (!r || paired.has(r)) continue;
    paired.add(a); paired.add(r);
    report.otherId.count++;
    if (report.otherId.examples.length < examples) report.otherId.examples.push({location: a.location, archive: a.id, replay: r.id});
  }
  const published = {numbers: new Set()};
  for (const a of A.map.values()) { const n = baseNumber(a.id); if (n) published.numbers.add(`${a.location}|${n}`); }
  for (const a of onlyA) {
    if (paired.has(a)) continue;
    const at = times.get(a.location), why = archiveOnlyReason(a, at, look, history, rules);
    report.onlyArchive.count++; add(report.onlyArchive.reasons, why);
    example(report.onlyArchive.examples, why, brief(a, at), examples);
  }
  for (const r of onlyR) {
    if (paired.has(r)) continue;
    const at = times.get(r.location), why = replayOnlyReason(r, at, look, published);
    report.onlyReplay.count++; add(report.onlyReplay.reasons, why);
    example(report.onlyReplay.examples, why, brief(r, at), examples);
  }
  for (const [key, a] of A.map) {
    const r = R.map.get(key);
    if (!r) continue;
    report.both++;
    if (a.shapes?.some?.((s) => s?.provenance === 'provider')) report.shapes.archiveProvider++;
    let differs = false;
    for (const field of FIELDS) {
      if (JSON.stringify(a[field] ?? null) === JSON.stringify(r[field] ?? null)) continue;
      differs = true;
      if (field === 'text') {
        const d = textDifference(a.text, r.text);
        const name = d.whitespaceOnly ? 'text-whitespace' : 'text';
        add(report.differ.fields, name);
        example(report.differ.examples, name, {location: a.location, id: a.id, ...d}, examples);
      } else {
        add(report.differ.fields, field);
        const show = (v) => (field === 'permanent' || field === 'cancelled' ? v ?? null : iso(v) ?? null);
        example(report.differ.examples, field, {location: a.location, id: a.id, archive: show(a[field]), replay: show(r[field])}, examples);
      }
    }
    if (differs) report.differ.count++;
    const why = shapeDifference(a.shapes, r.shapes);
    if (!why) { report.shapes.same++; continue; }
    report.shapes.differ++; add(report.shapes.reasons, why);
    example(report.shapes.examples, why, {location: a.location, id: a.id, archive: (a.shapes || []).map((s) => s?.kind), replay: (r.shapes || []).map((s) => s?.kind)}, examples);
  }
  report.distance = report.onlyArchive.count + report.onlyReplay.count + report.otherId.count + report.differ.count;
  return report;
}

/** The facts of the history checkout the reasons need: its first day, the
 * days not read (ms ranges) and 00:00 after the last day read. */
export function historyFacts(state) {
  const days = Object.keys(state?.days || {}).sort();
  if (!days.length) throw new Error('The history branch has no day read yet');
  const firstDay = state.firstDay ?? days[0];
  const first = Date.parse(`${firstDay}T00:00:00Z`);
  const afterRead = Date.parse(`${days.at(-1)}T00:00:00Z`) + DAY;
  const missing = missingDays(state).map(({from, to}) => ({from: Date.parse(`${from}T00:00:00Z`), to: Date.parse(`${to}T00:00:00Z`) + DAY}));
  return {firstDay, first, afterRead, missing, done: state.done === true};
}

/** Throws unless the rows are read far enough for every time compared (a
 * part can come up to PART_WINDOW_MS after the first). */
export function assertReadFor(history, times) {
  const last = Math.max(...times.values());
  if (!(last + PART_WINDOW_MS <= history.afterRead))
    throw new Error(`The history branch is read to ${iso(history.afterRead)}; comparing at ${iso(last)} needs the rows to ${iso(last + PART_WINDOW_MS)}`);
}

/** The times one point is compared at (Map location → ms): each location's
 * fetchedAt (`fetched`) or the point's buildAt (`build`), for the locations
 * the collector reads that the point fetched. */
export function timesOf(side, mode = 'fetched') {
  if (mode !== 'fetched' && mode !== 'build') throw new Error(`--time takes fetched or build, not ${JSON.stringify(mode)}`);
  const times = new Map();
  for (const code of batchCodes) if (side.fetched.has(code)) times.set(code, mode === 'build' ? side.buildAt : side.fetched.get(code));
  if (!times.size) throw new Error('The archive point fetched none of the locations');
  return times;
}

/** One archive point against the replay of each rule set. */
export function comparePoint({side, variants, rows, history, mode = 'fetched', examples = 3}) {
  const times = timesOf(side, mode);
  assertReadFor(history, times);
  const spread = [...times.values()];
  const out = {
    buildAt: iso(side.buildAt), time: mode, from: iso(Math.min(...spread)), to: iso(Math.max(...spread)),
    locations: times.size, notFetched: side.skipped, partial: Math.min(...spread) < history.first + 180 * DAY,
    variants: [],
  };
  for (const v of variants) {
    const replay = replayAtTimes(v.index, times);
    out.variants.push({rules: v.changed, ...compareItems({archive: side.items, replay: replay.items, times, index: v.index, rows, history, rules: v.rules, examples, look: v.look})});
  }
  return out;
}

/** The rule sets: the base (RULES with --rule) first, then each --try. */
export function ruleSets(base = {}, tries = []) {
  const baseRules = checkRules(base);
  const sets = [{changed: {...base}, rules: baseRules}];
  const seen = new Set([JSON.stringify(baseRules)]);
  const push = (change) => {
    const rules = checkRules({...base, ...change});
    const k = JSON.stringify(rules);
    if (seen.has(k)) return;
    seen.add(k);
    sets.push({changed: {...base, ...change}, rules});
  };
  for (const t of tries) {
    if (t === 'all') {
      for (const [name, values] of Object.entries(RULE_VALUES)) for (const value of values) if (baseRules[name] !== value) push({[name]: value});
      continue;
    }
    const change = {};
    for (const part of String(t).split(',')) { const [name, value] = parseRule(part); change[name] = value; }
    push(change);
  }
  return sets;
}

/** The rule sets ranked by the notices that differ over all points (fewest first). */
export function ranking(points) {
  if (!points.length) return [];
  return points[0].variants.map((v, i) => {
    const sum = (f) => points.reduce((n, p) => n + f(p.variants[i]), 0);
    return {
      rules: v.rules, distance: sum((x) => x.distance), onlyArchive: sum((x) => x.onlyArchive.count), onlyReplay: sum((x) => x.onlyReplay.count),
      otherId: sum((x) => x.otherId.count), differ: sum((x) => x.differ.count), shapesDiffer: sum((x) => x.shapes.differ),
    };
  }).sort((a, b) => a.distance - b.distance);
}

/** The archive points to compare: those at --at, or every point the rows are
 * read far enough for. [{buildAt, point}] oldest first. */
export function archivePoints(archiveDir, history, at = []) {
  if (at.length) return at.map((t) => {
    const hit = pointAt(archiveDir, new Date(t).toISOString());
    if (!hit) throw new Error(`The archive has no point at or before ${iso(t)}`);
    return hit;
  });
  const dir = path.join(archiveDir, ROOT, 'index');
  if (!fs.existsSync(dir)) throw new Error(`No ${ROOT}/index in ${archiveDir}`);
  const all = fs.readdirSync(dir, {recursive: true}).filter((f) => String(f).endsWith('.json')).sort()
    .flatMap((f) => JSON.parse(fs.readFileSync(path.join(dir, String(f)), 'utf8')).points);
  const points = all.filter((p) => Date.parse(p.buildAt) + PART_WINDOW_MS <= history.afterRead);
  if (!points.length) throw new Error(`No archive point before the rows read (to ${iso(history.afterRead)}); the first is ${all[0]?.buildAt ?? 'missing'}`);
  return points;
}

/** Everything the CLI prints. */
export function overlap({historyDir, archiveDir, at = [], mode = 'fetched', base = {}, tries = [], examples = 3, log = () => {}}) {
  const state = JSON.parse(fs.readFileSync(path.join(historyDir, 'v1', 'state.json'), 'utf8'));
  const history = historyFacts(state);
  const points = archivePoints(archiveDir, history, at);
  const sets = ruleSets(base, tries);
  const {days, rows} = readHistoryRows(historyDir);
  log(`${rows.length} rows of ${days} days; ${points.length} archive points; ${sets.length} rule sets`);
  const variants = sets.map((s) => {
    const index = buildIndex(rows, s.rules);
    return {...s, index, look: lookups(index, rows)};
  });
  const results = [];
  for (const p of points) {
    const {point, bytes} = rebuild(archiveDir, p.point);
    log(`${point.buildAt}: rebuilt, sha256 matches`);
    const side = archiveSide(JSON.parse(bytes.toString('utf8')));
    results.push({sha256: point.sha256, ...comparePoint({side, variants, rows, history, mode, examples})});
  }
  return {
    history: {firstDay: history.firstDay, readTo: iso(history.afterRead), done: history.done, missing: history.missing.map((m) => [iso(m.from), iso(m.to)])},
    rules: RULES, points: results, ranking: ranking(results),
  };
}

const USAGE = 'Usage: replay-overlap.mjs --history <history checkout> --archive <archive checkout> [--at <ISO>]... [--time fetched|build] [--rule <name>=<value>]... [--try <name>=<value>[,...]|all]... [--examples <n>]';

export function parseArgs(argv) {
  const opt = {at: [], mode: 'fetched', base: {}, tries: [], examples: 3};
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) throw new Error(USAGE);
    if (flag === '--history') opt.historyDir = value;
    else if (flag === '--archive') opt.archiveDir = value;
    else if (flag === '--time') opt.mode = value;
    else if (flag === '--rule') { const [name, v] = parseRule(value); opt.base[name] = v; }
    else if (flag === '--try') opt.tries.push(value);
    else if (flag === '--examples') { opt.examples = Number(value); if (!Number.isInteger(opt.examples) || opt.examples < 0) throw new Error('--examples takes a whole number'); }
    else if (flag === '--at') { const t = Date.parse(value); if (!Number.isFinite(t)) throw new Error(`--at takes an ISO time, not ${JSON.stringify(value)}`); opt.at.push(t); }
    else throw new Error(USAGE);
  }
  if (!opt.historyDir || !opt.archiveDir) throw new Error(USAGE);
  if (opt.mode !== 'fetched' && opt.mode !== 'build') throw new Error(`--time takes fetched or build, not ${JSON.stringify(opt.mode)}`);
  ruleSets(opt.base, opt.tries); // a misspelt --try stops here, before the rows are read
  return opt;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    const opt = parseArgs(process.argv.slice(2));
    console.log(JSON.stringify(overlap({...opt, log: (m) => console.error(m)}), null, 1));
  } catch (e) { console.error(e.message); process.exit(1); }
}
