// Reads past NOTAMs, one UTC day at a time from the oldest the Korean AIM
// search still holds, into day files on the `history` branch
// (history/xnotam.mjs has the source and the file format; the README has the
// branch). One request at a time, GAP_MS apart. Each run goes on from
// v1/state.json until its time budget is spent, the end day is done, or the
// source refuses or keeps failing; then the workflow commits what was read.
//
//   node history/backfill.mjs --dir <history checkout> [--minutes 45]
//     [--end 2026-12-03] [--summary <file>] [--output <file>]
import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {
  BASE, SEARCH_URL, USER_AGENT, ROWS_PER_PAGE, MAX_PAGES, collectorCodes, groupsOf, searchBody, searchHeaders,
  parsePage, dayRows, dayPath, packDay, nextDay, robotsAllows,
} from './xnotam.mjs';

export const GAP_MS = 5000;
export const RETRY_WAITS_MS = [30000, 120000];
/** The archive of published snapshots starts on 2026-12-02; one day of overlap. */
export const END_DAY = '2026-12-03';
/** Where the search for the oldest day starts (the source held 2024-06-01 and
 * nothing on 2023-12-01 when checked). */
export const SEARCH_FROM = '2023-06-01';
/** The location whose day count finds the oldest day: it has NOTAMs every day. */
export const PROBE_CODE = 'RJJJ';
export const STATE_PATH = 'v1/state.json';

/** The source said no (or answered in a way that must not be retried). */
export class Refused extends Error {}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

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

/** A client for the search: one request at a time, at least `gap` apart, with
 * retries for network errors, 5xx and unreadable bodies; 401, 403 and 429
 * (and redirects, which would lead to a login or an error page) stop it. */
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
        if (e instanceof Refused) throw e;
        error = e;
      }
    }
    throw error;
  }
  return {
    get requests() { return requests; },
    async robots() {
      return attempt(async () => {
        await pace();
        const r = await fetcher(`${BASE}/robots.txt`, {headers: {'user-agent': USER_AGENT}, redirect: 'manual', signal: AbortSignal.timeout(30000)});
        if (r.status === 404) return '';
        if (r.status !== 200) throw new Error(`robots.txt ${r.status}`);
        return r.text();
      });
    },
    async page({day, codes, page}) {
      return attempt(async () => {
        await pace();
        const r = await fetcher(SEARCH_URL, {method: 'POST', headers: searchHeaders, body: searchBody({day, codes, page}).toString(), redirect: 'manual', signal: AbortSignal.timeout(60000)});
        if ([401, 403, 429].includes(r.status) || (r.status >= 300 && r.status < 400)) throw new Refused(`search answered ${r.status}`);
        if (r.status !== 200) throw new Error(`search answered ${r.status}`);
        return parsePage(await r.text());
      });
    },
  };
}

/** Every row of one day for one group of locations, checked against the
 * source's own count: the distinct SEQs read must equal `Total`. */
export async function readGroup(search, day, codes) {
  const seen = new Map();
  let total = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const got = await search.page({day, codes, page});
    if (total === null) total = got.total;
    else if (got.total !== total) throw new Error(`${day} ${codes[0]}…: Total changed from ${total} to ${got.total} while paging`);
    for (const r of got.rows) seen.set(r.SEQ, r);
    if (seen.size >= total) break;
    if (got.rows.length < ROWS_PER_PAGE) break;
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
 * One run. Returns {days, rows, more, stopped, state}. Never throws for the
 * source's failures: they end the run with `stopped` set, so the days read so
 * far are kept.
 */
export async function backfill({dir, search = client(), now = Date.now, budgetMs = 45 * 60000, end = END_DAY, codes = collectorCodes()}) {
  const started = now();
  const groups = groupsOf(codes);
  let state = readState(dir) ?? {
    source: `${SEARCH_URL} (international NOTAMs, by issue time)`,
    codes, end, firstDay: null, next: null, done: false, days: {},
  };
  if (state.done) return {days: 0, rows: 0, more: false, stopped: null, state};
  if (state.codes.join(',') !== codes.join(',')) throw new Error('The location list changed since the backfill began; see the README before going on.');
  const out = {days: 0, rows: 0, more: false, stopped: null};
  const stop = (reason) => { out.stopped = reason; state.stopped = {at: new Date(now()).toISOString(), reason}; };
  try {
    const robots = await search.robots();
    if (!robotsAllows(robots, '/xNotam/searchAllNotam.do')) { stop('robots.txt now disallows the search'); writeState(dir, state); return {...out, state}; }
    if (!state.firstDay) {
      state.firstDay = await oldestDay(search, {end});
      state.next = state.firstDay;
    }
    while (state.next <= end) {
      if (now() - started > budgetMs) { out.more = true; break; }
      const day = state.next, all = [], totals = [];
      for (const g of groups) {
        const {total, rows} = await readGroup(search, day, g);
        totals.push(total);
        all.push(...rows);
      }
      const rows = dayRows(day, all);
      const file = path.join(dir, dayPath(day));
      if (existsSync(file)) throw new Error(`${dayPath(day)} already exists`);
      mkdirSync(path.dirname(file), {recursive: true});
      writeFileSync(file, packDay(rows));
      state.days[day] = {rows: rows.length, totals};
      state.next = nextDay(day);
      state.stopped = null;
      state.updatedAt = new Date(now()).toISOString();
      writeState(dir, state);
      out.days++; out.rows += rows.length;
    }
    if (state.next > end) { state.done = true; out.more = false; }
  } catch (e) {
    stop(e instanceof Refused ? `refused: ${e.message}` : `failed: ${e.message}`);
    out.more = false;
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
  const r = await backfill({dir: a.dir, search, end, budgetMs: Number(a.minutes || 45) * 60000});
  const s = r.state;
  const lines = [
    `Past NOTAMs: ${r.days} days, ${r.rows} rows read in ${search.requests} requests.`,
    `Oldest day ${s.firstDay ?? '-'}, next ${s.next ?? '-'}, end ${s.end}${s.done ? ' (done)' : ''}.`,
    ...(r.stopped ? [`Stopped: ${r.stopped}`] : []),
  ];
  console.log(lines.join('\n'));
  if (a.summary) appendFileSync(a.summary, lines.join('\n\n') + '\n');
  if (r.stopped) console.log(`::warning::${r.stopped}`);
  if (a.output) appendFileSync(a.output, `days=${r.days}\nmore=${r.more}\ndone=${s.done}\nstopped=${r.stopped ? 'true' : 'false'}\n`);
}
