// Write the source items of past points for the compiler (README "Past
// points as snapshots", step 1). For each point P of the schedule in a range
// of days, replayAt (replay-src.mjs) gives the collector's aviation items at
// P; an item is written the first time its srcHash is seen in this run, into
// the file of P's UTC day. Writing every item of every point would take tens
// of GB (12 points a day, about 3,000 items each); the first sight of each
// is what the compiler needs, and the recorder looks each one up by srcHash.
//
//   node --no-warnings --experimental-transform-types --import ./runtime/register.mjs \
//     history/replay-emit.mjs --history <history checkout> --from <day> --to <day> --until <ISO> \
//     --out <dir> [--every <hours>]
//
// <out> gets YYYY/MM/DD.ndjson (one source item a line, the input of the
// private compiler) and emit-<from>.json (the range, counts, and the
// collector and history commits). --to is the first day not written; no
// point at or after --until is written. Stops (exit 1) on the first point
// where recordsAt refuses the rows (a NOTAMR or NOTAMC listed with what it names).
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {buildIndex, readHistoryRows, replayAt, srcHash} from './replay-src.mjs';
import {EVERY_HOURS, checkEvery, dayOf, iso, pointsBetween} from './replay-plan.mjs';

/** The commit checked out in `dir`, or null. */
export function commitOf(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Write the items first seen at the points in [from, until) to out.
 * `index`: buildIndex of all rows. Returns the summary written to emit-<day>.json.
 */
export function emit({index, from, until, out, every = EVERY_HOURS, log = () => {}, extra = {}}) {
  const points = pointsBetween(from, until, every);
  if (!points.length) throw new Error(`No point between ${iso(from)} and ${iso(until)}`);
  fs.mkdirSync(out, {recursive: true});
  const seen = new Set();
  const days = [];
  let lines = [], day = null, items = 0, maxItems = 0;
  const started = performance.now();
  const flush = () => {
    if (day === null) return;
    const file = path.join(out, ...day.split('-')) + '.ndjson';
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, lines.join(''), {flag: 'wx'});
    days.push({day, items: lines.length});
    log(`${day}: ${lines.length} new items`);
    lines = [];
  };
  for (const at of points) {
    if (dayOf(at) !== day) { flush(); day = dayOf(at); }
    const payload = replayAt(index, at);
    maxItems = Math.max(maxItems, payload.items.length);
    for (const item of payload.items) {
      const src = srcHash(item);
      if (seen.has(src)) continue;
      seen.add(src);
      lines.push(JSON.stringify(item) + '\n');
      items++;
    }
  }
  flush();
  const summary = {
    from: dayOf(from), until: iso(until), every, points: points.length, first: iso(points[0]), last: iso(points.at(-1)),
    items, maxItemsAtAPoint: maxItems, days, seconds: Math.round((performance.now() - started) / 100) / 10, ...extra,
  };
  fs.writeFileSync(path.join(out, `emit-${dayOf(from)}.json`), JSON.stringify(summary, null, 1) + '\n', {flag: 'wx'});
  return summary;
}

const USAGE = 'Usage: replay-emit.mjs --history <dir> --from <day> --to <day> --until <ISO> --out <dir> [--every <hours>]';

function main(argv) {
  const opt = {every: EVERY_HOURS};
  for (let i = 0; i < argv.length; i += 2) {
    const v = argv[i + 1];
    if (v === undefined) throw new Error(USAGE);
    const key = {'--history': 'history', '--from': 'from', '--to': 'to', '--until': 'until', '--out': 'out', '--every': 'every'}[argv[i]];
    if (!key) throw new Error(USAGE);
    opt[key] = key === 'every' ? Number(v) : v;
  }
  if (!opt.history || !opt.from || !opt.to || !opt.until || !opt.out) throw new Error(USAGE);
  checkEvery(opt.every);
  const from = Date.parse(`${opt.from}T00:00:00Z`), to = Date.parse(`${opt.to}T00:00:00Z`), until = Date.parse(opt.until);
  if (![from, to, until].every(Number.isFinite) || to <= from) throw new Error('--from, --to and --until must be days and a time, --to after --from');
  const {days, rows} = readHistoryRows(opt.history);
  const index = buildIndex(rows);
  console.log(`${days} days, ${rows.length} rows, ${index.stats.entries} notices.`);
  const summary = emit({
    index, from, until: Math.min(to, until), out: opt.out, every: opt.every, log: (m) => console.log(m),
    extra: {collector: commitOf(path.join(import.meta.dirname, '..')), history: commitOf(opt.history), rows: rows.length},
  });
  console.log(`${summary.points} points from ${summary.first} to ${summary.last}: ${summary.items} distinct items in ${summary.seconds} s.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try { main(process.argv.slice(2)); } catch (e) { console.log(`::error::${e.message.split('\n')[0]}`); console.error(e.message); process.exit(1); }
}
