// Which past points are replayed, and the facts a replayed point carries
// about the rows it was made from (README "Past points as snapshots").
//
// Points are at odd UTC hours, every EVERY_HOURS hours (the hours NOTAM Watch
// publishes at), from the first day of the history branch up to, not
// including, the earlier of: 00:00 UTC after the last day read, and the
// archive's first point (firstBuildAt of its v1/latest.json), which the
// screen shows from the archive instead. Nothing is replayed until the
// history branch is read to its end (state.done): before that a point's
// rows (a part may come up to PART_WINDOW_MS later) and its missingDays can
// still change.
//
//   node history/replay-plan.mjs --state <history v1/state.json> --archive-latest <archive v1/latest.json> \
//     [--every <hours>] [--chunk-days <n>] [--output <file>]
// prints the range, the number of points and the chunks (whole UTC days) the
// source items are written in; with --output also `until`, `points` and
// `chunks` (JSON) for a workflow. Stops when there is no chunk or more than a
// matrix takes (MAX_CHUNKS).
//
//   node history/replay-plan.mjs --state <file> --archive-latest <file> --view-latest <history-view v1/latest.json> \
//     [--every <hours>] [--output <file>]
// prints the points left after the newest one recorded (a missing file: none
// recorded); with --output also `left`.
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';

const HOUR = 3600000;
const DAY = 24 * HOUR;
export const EVERY_HOURS = 2;
/** The most jobs a matrix makes (GitHub Actions). */
export const MAX_CHUNKS = 256;
/** The first days after the first day read hold only part of what was in
 * force (NOTAMs issued before it are missing); from this many days on, the
 * set is nearly whole (design: the count reaches about the archive's at 180
 * days). A point before is marked partial. */
export const PARTIAL_DAYS = 180;
/** Where the rows come from, written into every replayed point. */
export const REPLAY_ORIGIN = Object.freeze({
  name: 'AIM Korea NOTAM search (SEARCH ALL, international NOTAMs)',
  url: 'https://aim.koca.go.kr/',
  publisher: 'Ministry of Land, Infrastructure and Transport, Republic of Korea',
});

const DAY_TEXT = /^\d{4}-\d{2}-\d{2}$/;
const dayMs = (day) => {
  if (!DAY_TEXT.test(String(day))) throw new Error(`not a day: ${JSON.stringify(day)}`);
  const t = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== day) throw new Error(`not a day: ${day}`);
  return t;
};
export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
export const iso = (ms) => new Date(ms).toISOString();

export function checkEvery(every) {
  if (![2, 4, 6, 8, 12, 24].includes(every)) throw new Error(`every must be 2, 4, 6, 8, 12 or 24 hours, not ${every}`);
  return every;
}

/** The point times in [from, until): odd UTC hours 1, 1 + every, ... of each day. */
export function pointsBetween(from, until, every = EVERY_HOURS) {
  checkEvery(every);
  const out = [];
  for (let day = Math.floor(from / DAY) * DAY; day < until; day += DAY)
    for (let h = 1; h < 24; h += every) {
      const t = day + h * HOUR;
      if (t >= from && t < until) out.push(t);
    }
  return out;
}

/** Whether `t` is a point of the schedule. */
export const isPoint = (t, every = EVERY_HOURS) =>
  Number.isInteger(t) && t % HOUR === 0 && (new Date(t).getUTCHours() - 1) % checkEvery(every) === 0;

/** The days read (v1/state.json `days`), oldest first. */
function daysRead(state) {
  const days = Object.keys(state?.days || {}).sort();
  if (!days.length) throw new Error('The history branch has no day read yet');
  days.forEach(dayMs);
  return days;
}

/** Throws unless the history branch is read to its end. */
export function assertDone(state) {
  if (state?.done !== true) throw new Error('The history branch is not read to its end yet (v1/state.json done is not true); nothing is replayed before');
  return state;
}

/** The span the rows are read for (ms): 00:00 of the first day (firstDay, or
 * the first day read) and 00:00 after the last day read. Whether the branch
 * is read to its end is not checked (replayRange does). */
export function readSpan(state) {
  const days = daysRead(state);
  const firstDay = state.firstDay ?? days[0];
  return {firstDay, first: dayMs(firstDay), afterRead: dayMs(days.at(-1)) + DAY};
}

/** {from, until} of the replay (ms): from the first day read to the earlier of
 * 00:00 after the last day read and the archive's first point. Throws unless
 * the history branch is read to its end. */
export function replayRange(state, archiveFirstBuildAt) {
  assertDone(state);
  const {first, afterRead} = readSpan(state);
  const archive = Date.parse(archiveFirstBuildAt);
  if (!Number.isFinite(archive)) throw new Error('The archive has no firstBuildAt');
  return {from: first, until: Math.min(afterRead, archive), afterRead, archive};
}

/** Days between the first and the last day read that were not read, as ranges. */
export function missingDays(state) {
  const days = daysRead(state), have = new Set(days), out = [];
  for (let t = dayMs(state.firstDay ?? days[0]); t <= dayMs(days.at(-1)); t += DAY) {
    const day = dayOf(t);
    if (have.has(day)) continue;
    const last = out.at(-1);
    if (last && dayMs(last.to) + DAY === t) last.to = day;
    else out.push({from: day, to: day});
  }
  return out;
}

/** The `replay` member of a point at `at`, without the compiler and collector
 * revisions (added by the recorder). */
export function replayFacts(state, at) {
  const firstDay = state.firstDay ?? daysRead(state)[0];
  const partialUntil = dayMs(firstDay) + PARTIAL_DAYS * DAY;
  return {
    origin: REPLAY_ORIGIN,
    firstDay,
    missingDays: missingDays(state),
    partialUntil: iso(partialUntil),
    partial: at < partialUntil,
  };
}

/** The points split into chunks of whole UTC days: [{from: day, to: day (exclusive), points}]. */
export function chunks(range, every = EVERY_HOURS, chunkDays = 30) {
  if (!Number.isInteger(chunkDays) || chunkDays < 1) throw new Error('chunk-days must be a positive whole number');
  const out = [];
  for (let day = range.from; day < range.until; day += chunkDays * DAY) {
    const end = Math.min(day + chunkDays * DAY, Math.ceil(range.until / DAY) * DAY);
    const points = pointsBetween(day, Math.min(end, range.until), every).length;
    if (points) out.push({from: dayOf(day), to: dayOf(end), points});
  }
  return out;
}

/** chunks(), refused when there is none or more than a matrix takes. */
export function planChunks(range, every = EVERY_HOURS, chunkDays = 30) {
  const list = chunks(range, every, chunkDays);
  if (!list.length) throw new Error(`No point to replay between ${iso(range.from)} and ${iso(range.until)}`);
  if (list.length > MAX_CHUNKS) throw new Error(`${list.length} chunks; a matrix takes at most ${MAX_CHUNKS} jobs: write more days a chunk`);
  return list;
}

/** The points of the range after `newest` (ISO, or null when none is recorded). */
export function pointsLeft(range, newest, every = EVERY_HOURS) {
  const after = newest ? Date.parse(newest) : -Infinity;
  if (Number.isNaN(after)) throw new Error(`not a time: ${newest}`);
  return pointsBetween(range.from, range.until, every).filter((t) => t > after).length;
}

export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function main(argv) {
  const opt = {every: EVERY_HOURS, chunkDays: 30};
  for (let i = 0; i < argv.length; i += 2) {
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`${argv[i]} needs a value`);
    if (argv[i] === '--state') opt.state = v;
    else if (argv[i] === '--archive-latest') opt.latest = v;
    else if (argv[i] === '--every') opt.every = Number(v);
    else if (argv[i] === '--chunk-days') opt.chunkDays = Number(v);
    else if (argv[i] === '--output') opt.output = v;
    else if (argv[i] === '--view-latest') opt.view = v;
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (!opt.state || !opt.latest) throw new Error('Usage: replay-plan.mjs --state <file> --archive-latest <file> [--every h] [--chunk-days n | --view-latest file] [--output file]');
  checkEvery(opt.every);
  const range = replayRange(readJson(opt.state), readJson(opt.latest).firstBuildAt);
  if (opt.view) {
    const newest = fs.existsSync(opt.view) ? readJson(opt.view).buildAt : null;
    const left = pointsLeft(range, newest, opt.every);
    console.log(`${left} points left before ${iso(range.until)}${newest ? ` after ${newest}` : ', none recorded yet'}.`);
    if (opt.output) fs.appendFileSync(opt.output, `left=${left}\n`);
    return;
  }
  const list = planChunks(range, opt.every, opt.chunkDays);
  const points = list.reduce((n, c) => n + c.points, 0);
  console.log(`Points every ${opt.every} h from ${iso(range.from)} to before ${iso(range.until)}: ${points}, in ${list.length} chunks of up to ${opt.chunkDays} days.`);
  if (opt.output) fs.appendFileSync(opt.output, `until=${iso(range.until)}\npoints=${points}\nchunks=${JSON.stringify(list)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  // The log of a run cannot be read through the API; its annotations can.
  try { main(process.argv.slice(2)); } catch (e) { console.log(`::error::${e.message.split('\n')[0]}`); console.error(e.message); process.exit(1); }
}
