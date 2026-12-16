// Reads past NOTAMs, one UTC day at a time from the oldest the Korean AIM
// search still holds, into day files on the `history` branch
// (history/xnotam.mjs has the source and the file format; the README has the
// branch). One request at a time, GAP_MS apart. Each run goes on from
// v1/state.json until its time budget is spent, the end day is done, or the
// source refuses or keeps failing; then the workflow commits what was read.
//
//   node history/backfill.mjs --dir <history checkout> [--minutes 40]
//     [--end 2026-12-03] [--retry true] [--summary <file>] [--output <file>]
// --wait-max <minutes>: a run within the wait after a stop sleeps up to this
// long, then reads; every run hands over unless done or stopped for good.
// --retry true: read now even within the wait after a stop, a refusal's
// included (not after MAX_STOPS stops in a row).
import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {
  BASE, SEARCH_URL, USER_AGENT, ROWS_PER_PAGE, MAX_PAGES, collectorCodes, groupsOf, searchBody, searchHeaders,
  parsePage, dayRows, edgeRows, dayPath, packDay, nextDay, robotsAllows,
} from './xnotam.mjs';

export const GAP_MS = 5000;
export const RETRY_WAITS_MS = [30000, 120000];
/** The archive of published snapshots starts on 2026-12-02; one day of overlap. */
export const END_DAY = '2026-12-03';
/** Where the search for the oldest day starts (well before the source's
 * 3-year retention; it held 2023-12-11 and nothing older on 2026-12-10). */
export const SEARCH_FROM = '2023-06-01';
/** The source keeps about 3 years and removes the oldest days while we read
 * (2026-12-10: 2023-12-12, two days newer than 3 years before, dropped from
 * 138 to 79 rows in minutes). Days closer than FRONT_MARGIN_DAYS to 3 years
 * before the time of reading are skipped, not read in part. */
export const RETENTION_YEARS = 3;
export const FRONT_MARGIN_DAYS = 8;
export function frontDay(nowMs) {
  const d = new Date(nowMs);
  d.setUTCFullYear(d.getUTCFullYear() - RETENTION_YEARS);
  return addDays(d.toISOString().slice(0, 10), FRONT_MARGIN_DAYS);
}

/** The location whose day count finds the oldest day: it has NOTAMs every day.
 * A day where its group has none is taken as a fault, not as an empty day. */
export const PROBE_CODE = 'RJJJ';
export const STATE_PATH = 'v1/state.json';
/** After a stop, runs wait before trying again: 3 h, doubling with each stop
 * in a row up to 24 h; at least 24 h after a refusal. After MAX_STOPS stops
 * in a row the backfill stays stopped until `state.stopped` is removed by
 * hand. A run that read days and then failed (not refused) may be retried at
 * once, by the next run it starts. A run without a wait to sleep through
 * (no --wait-max; the schedule used to start such runs, until it was taken
 * out) measures the wait with SLACK_MS to spare; a run in a chain sleeps the
 * whole wait. */
export const BACKOFF_MS = 3 * 3600000;
export const MAX_BACKOFF_MS = 24 * 3600000;
export const MAX_STOPS = 8;
export const SLACK_MS = 30 * 60000;
/** A group other than RJJJ's with no NOTAMs on a day is read again once, this much later. */
export const EMPTY_RECHECK_MS = 60000;

/** The source said no (401, 403, 429, a redirect): not retried, and runs wait a day. */
export class Refused extends Error {}
/** An answer that a retry would not change (another 4xx): not retried. */
export class Final extends Error {}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
function addDays(day, n) { return new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10); }

export function readState(dir) {
  const file = path.join(dir, STATE_PATH);
  if (!existsSync(file)) return null;
  const s = JSON.parse(readFileSync(file, 'utf8'));
  if (s.next && !DAY.test(s.next)) throw new Error(`Bad state.next ${s.next}`);
  return s;
}

export function writeState(dir, state) {
  const file = path.join(dir, STATE_PATH);
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, JSON.stringify(state, null, 1) + '\n');
}

/** How long runs wait after the last stop, or Infinity once stopped for good. */
export function waitAfterStop(stopped) {
  if (!stopped) return 0;
  if ((stopped.count || 0) >= MAX_STOPS) return Infinity;
  if (stopped.retryNow) return 0;
  const backoff = Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** Math.max(0, (stopped.count || 1) - 1));
  return stopped.refused ? Math.max(MAX_BACKOFF_MS, backoff) : backoff;
}

/** A client for the search: one request at a time, at least `gap` apart, with
 * retries for network errors, 5xx and unreadable bodies; 401, 403 and 429
 * (and redirects, which would lead to a login or an error page) stop it, and
 * other 4xx are not retried. */
export function client({fetcher = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, gap = GAP_MS, waits = RETRY_WAITS_MS} = {}) {
  let last = -Infinity, requests = 0;
  async function pace() {
    const wait = last + gap - now();
    if (wait > 0) await sleep(wait);
    last = now();
    requests++;
  }
  async function attempt(fn) {
    let error;
    for (let i = 0; i <= waits.length; i++) {
      if (i) await sleep(waits[i - 1]);
      try { return await fn(); } catch (e) {
        if (e instanceof Refused || e instanceof Final) throw e;
        error = e;
      }
    }
    throw error;
  }
  const check = (r, what) => {
    if ([401, 403, 429].includes(r.status) || (r.status >= 300 && r.status < 400)) throw new Refused(`${what} answered ${r.status}`);
    if (r.status >= 400 && r.status < 500) throw new Final(`${what} answered ${r.status}`);
    if (r.status !== 200) throw new Error(`${what} answered ${r.status}`);
  };
  return {
    get requests() { return requests; },
    async robots() {
      return attempt(async () => {
        await pace();
        const r = await fetcher(`${BASE}/robots.txt`, {headers: {'user-agent': USER_AGENT}, redirect: 'manual', signal: AbortSignal.timeout(30000)});
        if (r.status === 404) return '';
        check(r, 'robots.txt');
        return r.text();
      });
    },
    async page({day, codes, page}) {
      return attempt(async () => {
        await pace();
        const r = await fetcher(SEARCH_URL, {method: 'POST', headers: searchHeaders, body: searchBody({day, codes, page}).toString(), redirect: 'manual', signal: AbortSignal.timeout(60000)});
        check(r, 'search');
        return parsePage(await r.text());
      });
    },
  };
}

/** Every row of one day for one group of locations, checked against the
 * source's own count: the distinct SEQs read must equal `Total`. A page that
 * adds no new row ends the paging (a source that ignores the page number). */
export async function readGroup(search, day, codes) {
  const seen = new Map();
  let total = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const got = await search.page({day, codes, page});
    if (total === null) total = got.total;
    else if (got.total !== total) throw new Error(`${day} ${codes[0]}…: Total changed from ${total} to ${got.total} while paging`);
    const before = seen.size;
    for (const r of got.rows) seen.set(r.SEQ, r);
    if (seen.size >= total || got.rows.length < ROWS_PER_PAGE) break;
    if (seen.size === before) break;
  }
  if (seen.size !== total) throw new Error(`${day} ${codes[0]}…: read ${seen.size} distinct rows of Total ${total}`);
  return {total, rows: [...seen.values()]};
}

/** The oldest day the source holds, by halving between SEARCH_FROM and the
 * end day on PROBE_CODE's day count. */
export async function oldestDay(search, {from = SEARCH_FROM, end = END_DAY} = {}) {
  const has = async (day) => (await search.page({day, codes: [PROBE_CODE], page: 1})).total > 0;
  if (!(await has(end))) throw new Error(`No ${PROBE_CODE} NOTAMs on ${end}; cannot find the oldest day`);
  if (await has(from)) return from;
  let lo = from, hi = end; // lo has none, hi has some
  while (daysBetween(lo, hi) > 1) {
    const mid = addDays(lo, Math.floor(daysBetween(lo, hi) / 2));
    if (await has(mid)) hi = mid; else lo = mid;
  }
  return hi;
}

/**
 * One run. Returns {days, rows, more, stopped, waiting, state}. Never throws
 * for the source's failures: they end the run with `stopped` set, so the days
 * read so far are kept. A run within the wait after a stop asks the source
 * nothing: it returns at once, or in a chain sleeps first (waitMaxMs).
 */
export async function backfill({dir, search = client(), retry = false, waitMaxMs = 0, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), budgetMs = 40 * 60000, end = END_DAY, codes = collectorCodes()}) {
  let started = now();
  // With waitMaxMs (a chain of runs that start each other): a run within the
  // wait after a stop sleeps up to waitMaxMs and then reads, and every run
  // hands over to the next unless the backfill is done or stopped for good,
  // so the chain goes on by itself (the backup schedule is taken out).
  const chain = waitMaxMs > 0;
  const groups = groupsOf(codes);
  const probeGroup = groups.findIndex((g) => g.includes(PROBE_CODE));
  let state = readState(dir) ?? {
    source: `${SEARCH_URL} (international NOTAMs, by issue time)`,
    codes, end, firstDay: null, next: null, edge: [], done: false, days: {}, stopped: null,
  };
  const out = {days: 0, rows: 0, more: false, stopped: null, waiting: false};
  if (state.done) return {...out, state};
  if (state.codes.join(',') !== codes.join(',')) throw new Error('The location list changed since the backfill began; see the README before going on.');
  const wait = waitAfterStop(state.stopped);
  const left = state.stopped && !(retry && wait !== Infinity) ? wait - (chain ? 0 : SLACK_MS) - (started - Date.parse(state.stopped.at)) : 0;
  if (left > 0) {
    if (chain && wait !== Infinity) {
      const ms = Math.min(left, waitMaxMs);
      await sleep(ms);
      out.slept = ms;
      started = now();
    }
    if (!chain || wait === Infinity || left > waitMaxMs) {
      out.waiting = true;
      out.more = chain && wait !== Infinity;
      out.stopped = wait === Infinity ? `stopped after ${state.stopped.count} stops in a row: ${state.stopped.reason}` : null;
      return {...out, state};
    }
  }
  const stop = (reason, refused, retryNow) => {
    out.stopped = reason;
    state.stopped = {at: new Date(now()).toISOString(), reason, refused, retryNow, count: (state.stopped?.count || 0) + 1};
  };
  try {
    const robots = await search.robots();
    if (!robotsAllows(robots, '/xNotam/searchAllNotam.do')) throw new Refused('robots.txt now disallows the search');
    if (!state.firstDay) {
      state.firstDay = await oldestDay(search, {end});
      state.next = state.firstDay;
      state.edge = [];
    }
    while (state.next <= end) {
      if (now() - started > budgetMs) { out.more = true; break; }
      const front = frontDay(now());
      if (state.next < front) {
        // Too close to the days the source is removing: skip them, once, on record.
        const at = new Date(now()).toISOString(), to = addDays(front, -1) < end ? addDays(front, -1) : end;
        const skip = {from: state.next, to, at, reason: `within ${FRONT_MARGIN_DAYS} days of the source's ${RETENTION_YEARS}-year retention`};
        if (state.stopped) skip.after = state.stopped.reason;
        (state.skipped ||= []).push(skip);
        // Days read before this rule (no `at`) that are now past the front may
        // have been read while the source was removing them.
        for (const [d, v] of Object.entries(state.days)) if (d < front && !v.at && !v.atFront) v.atFront = at;
        state.next = front;
        state.edge = [];
        if (state.next > end) state.stopped = null;
        writeState(dir, state);
        if (state.next > end) break;
      }
      const day = state.next, all = [], totals = [];
      for (const [i, g] of groups.entries()) {
        let {total, rows} = await readGroup(search, day, g);
        if (i === probeGroup && total === 0) throw new Error(`${day}: no NOTAMs at all for the group with ${PROBE_CODE}; not writing an empty day`);
        // A day is written once: an empty group is asked again before it is believed.
        if (total === 0) { await sleep(EMPTY_RECHECK_MS); ({total, rows} = await readGroup(search, day, g)); }
        totals.push(total);
        all.push(...rows);
      }
      // Rows left out of the day before (issued at this day's 00:00) must be here.
      const seqs = new Set(all.map((r) => r.SEQ));
      const lost = (state.edge || []).filter((s) => !seqs.has(s));
      if (lost.length) throw new Error(`${day}: rows issued at 00:00 and left out of the day before are missing (${lost.slice(0, 3).join(', ')})`);
      const rows = dayRows(day, all);
      const file = path.join(dir, dayPath(day));
      if (existsSync(file)) throw new Error(`${dayPath(day)} already exists`);
      mkdirSync(path.dirname(file), {recursive: true});
      writeFileSync(file, packDay(rows));
      state.days[day] = {rows: rows.length, totals, at: new Date(now()).toISOString()};
      state.edge = edgeRows(day, all).map((r) => r.SEQ);
      state.next = nextDay(day);
      state.stopped = null;
      state.updatedAt = new Date(now()).toISOString();
      writeState(dir, state);
      out.days++; out.rows += rows.length;
    }
    if (state.next > end) { state.done = true; out.more = false; }
  } catch (e) {
    const refused = e instanceof Refused;
    // After a run that read days and then failed (not refused), the next run
    // may read at once; when it fails too, the waits apply. In a chain every
    // stop hands over (the next run sleeps the wait) until MAX_STOPS.
    const retryNow = !refused && out.days > 0;
    stop(`${refused ? 'refused' : 'failed'}: ${e.message}`, refused, retryNow);
    out.more = chain ? state.stopped.count < MAX_STOPS : retryNow;
  }
  writeState(dir, state);
  return {...out, state};
}

function args(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i += 2) a[argv[i].replace(/^--/, '')] = argv[i + 1];
  return a;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = args(process.argv.slice(2));
  if (!a.dir) throw new Error('--dir is required');
  const end = a.end || END_DAY;
  if (!DAY.test(end)) throw new Error(`Bad --end ${end}`);
  const search = client();
  if (a.retry !== undefined && !['true', 'false'].includes(a.retry)) throw new Error(`Bad --retry ${a.retry}`);
  const waitMax = Number(a['wait-max'] || 0);
  if (!(waitMax >= 0)) throw new Error(`Bad --wait-max ${a['wait-max']}`);
  const r = await backfill({dir: a.dir, search, end, retry: a.retry === 'true', waitMaxMs: waitMax * 60000, budgetMs: Number(a.minutes || 40) * 60000});
  const s = r.state;
  const lines = [
    ...(r.slept ? [`Slept ${Math.round(r.slept / 60000)} minutes of the wait after the stop at ${s.stopped?.at}.`] : []),
    r.waiting ? `Past NOTAMs: waiting after the last stop (${s.stopped?.at}).` : `Past NOTAMs: ${r.days} days, ${r.rows} rows read in ${search.requests} requests.`,
    `Oldest day ${s.firstDay ?? '-'}, next ${s.next ?? '-'}, end ${s.end}${s.done ? ' (done)' : ''}.`,
    ...(r.stopped ? [`Stopped: ${r.stopped}`] : []),
  ];
  console.log(lines.join('\n'));
  if (a.summary) appendFileSync(a.summary, lines.join('\n\n') + '\n');
  if (r.stopped) console.log(`::warning::${r.stopped}`);
  if (a.output) appendFileSync(a.output, `days=${r.days}\nslept=${Math.round((r.slept || 0) / 60000)}\nmore=${r.more}\ndone=${s.done}\nstopped=${r.stopped ? 'true' : 'false'}\n`);
}
