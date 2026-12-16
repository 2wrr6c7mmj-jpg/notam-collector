// Reads the past navigational warnings of the China MSA bureaus
// (history/cn-msa.mjs) into day files on the `history-navwarn` branch, newest
// day first, from END_DAY back as far as the lists go (Beijing days, as the
// lists date them). One request at a time, GAP_MS apart.
//
// The lists are newest first, 20 rows a page. A day is written once every
// bureau's list has been read past it (to a row of an earlier day), so the
// day file holds every warning the lists date on that day. Rows that move
// down the lists while they are read (new warnings are added on top) come
// again on a later page; they are dropped by URL (the last SEEN_URLS URLs
// read in each list, and the URLs of the days written lately). A row dated after a day
// already written, and not seen before, goes into the day being written,
// marked `late`.
//
//   node --experimental-transform-types --import ./runtime/register.mjs history/cn-backfill.mjs \
//     --dir <history-navwarn checkout> [--minutes 240] [--wait-max 90] [--retry true]
//     [--summary <file>] [--output <file>]
import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {robotsAllows} from './xnotam.mjs';
import {BASE, USER_AGENT, bureaus, pageUrl, listSize, listRows, listTemplateRows, restricted, articleRow, articleRedirect, dayPath, packDay, addDays} from './cn-msa.mjs';

/** The live collector reads the same site from the same kind of address: go slowly. */
export const GAP_MS = 5000;
export const RETRY_WAITS_MS = [30000, 120000];
/** A floor below the oldest rows of the lists (2015-11 on 2026-12-11): the backfill reads every list to its end. */
export const FROM_DAY = '2010-01-01';
/** The archive of published snapshots starts on 2026-12-02; two days of overlap. */
export const END_DAY = '2026-12-03';
export const STATE_PATH = 'v1/state.json';
/** URLs of written days are kept this many days above the day being read, to drop rows that move down the lists. */
export const RECENT_DAYS = 45;
/** Each list keeps the URLs of its last pages read (newest first), to drop rows that move down past the days kept in `recent`. */
export const SEEN_URLS = 100;
/** A list page read longer ago than this is read again before the next one: rows removed above it move rows up past it. */
export const REREAD_MS = 10 * 60000;
/** The backfill stops when this many of the last UNREAD_WINDOW articles (attachments aside) were not read. */
export const UNREAD_WINDOW = 40;
export const UNREAD_LIMIT = 20;
/** The page kept with a row whose body was not read, to read it again later. */
export const KEEP_HTML = 60000;
/** Pages a list may go back in a row looking for a row read before. */
export const MAX_BACK = 10;
/** More rows than this in one day that show up after their own day was written: something is reading the lists again. */
export const LATE_LIMIT = 50;
/** Runs an article may fail in (after the client's own retries) before it is stored as unreachable. */
export const FAIL_RUNS = 3;
/** …and over at least this long, so that an outage of a few hours does not count. */
export const FAIL_SPAN_MS = 24 * 3600000;
/** After a stop, runs wait 3 h, doubling to 24 h (at least 24 h after a refusal); after MAX_STOPS stops in a row the backfill stays stopped. */
export const BACKOFF_MS = 3 * 3600000;
export const MAX_BACKOFF_MS = 24 * 3600000;
export const MAX_STOPS = 8;
/** A backfill that has written no day for this long asks for a look. */
export const STALE_MS = 48 * 3600000;

/** The source said no (401, 403, 412, 429, a restriction page, a redirect of a list; an article turned away while the bureau's list cannot be read either): runs wait a day. */
export class Refused extends Error {}
/** Too many recent articles were not read: the parser or the site needs a look. Not retried at once, and counted across days written. */
export class Unread extends Error {}
/** A stop that waits for a person whatever the wait: a wrong state, say. */
export class Person extends Error {}
/** An answer a retry would not change (a 3xx not followed, or another 4xx). */
export class Final extends Error {
  constructor(message, status, location) { super(message); this.status = status; this.location = location; }
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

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

/**
 * Why the backfill needs someone to look, or null: undated rows set aside
 * that no one has seen (skippedSeen), stopped for good, a stop only a person
 * can end, or no day written for STALE_MS. Runs then fail, and
 * the chain leaves the next run to the schedule, whose failures are heard.
 */
export function needsLook(state, t) {
  const s = state.stopped;
  if (!state.done && waitAfterStop(s) === Infinity) return `stopped after ${s.count} stops in a row: ${s.reason}`;
  if (!state.done && s?.person) return `waits for a person (stop ${s.count}): ${s.reason}`;
  if ((state.skipped?.length || 0) > (state.skippedSeen || 0)) return `${state.skipped.length - (state.skippedSeen || 0)} list rows set aside, undated or dated out of range (skipped)`;
  if (state.done) return null;
  if (state.updatedAt && t - Date.parse(state.updatedAt) > STALE_MS) return `no day written since ${state.updatedAt}${s ? `; last stop: ${s.reason}` : ''}`;
  return null;
}

/** How long runs wait after the last stop, or Infinity once stopped for good. */
export function waitAfterStop(stopped) {
  if (!stopped) return 0;
  if ((stopped.count || 0) >= MAX_STOPS) return Infinity;
  if (stopped.retryNow) return 0;
  const backoff = Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** Math.max(0, (stopped.count || 1) - 1));
  return stopped.refused ? Math.max(MAX_BACKOFF_MS, backoff) : backoff;
}

/** GET, one request at a time, at least `gap` apart, with retries for network errors and 5xx. */
export function client({fetcher = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, gap = GAP_MS, waits = RETRY_WAITS_MS} = {}) {
  let last = -Infinity, requests = 0;
  async function pace() {
    const wait = last + gap - now();
    if (wait > 0) await sleep(wait);
    last = now();
    requests++;
  }
  async function get(first, {missingOk = false, article = false} = {}) {
    let error, url = first;
    const visited = [];
    for (let i = 0; i <= waits.length; i++) {
      if (i) await sleep(waits[i - 1]);
      try {
        await pace();
        const r = await fetcher(url, {headers: {'user-agent': USER_AGENT}, redirect: 'manual', signal: AbortSignal.timeout(60000)});
        if (missingOk && r.status === 404) return null;
        // 412 is what the bot checks of Chinese government sites answer.
        if ([401, 403, 412, 429].includes(r.status)) throw new Refused(`${url} answered ${r.status}`);
        if (r.status >= 300 && r.status < 400) {
          const location = r.headers?.get?.('location') || '';
          const next = article && [301, 302, 303, 307, 308].includes(r.status) ? articleRedirect(url, location) : null;
          if (next && visited.length < 2 && next !== first && !visited.includes(next)) {
            visited.push(url);
            url = next;
            i--;
            continue;
          }
          throw new Final(`${first} answered ${r.status}${visited.length ? ` after ${visited.length} redirects` : ''}`, r.status, safeLocation(url, location));
        }
        // 408 is the server's own time running out: tried again as a 5xx is.
        if (r.status >= 400 && r.status < 500 && r.status !== 408) throw new Final(`${url} answered ${r.status}`, r.status);
        if (r.status !== 200) throw new Error(`${url} answered ${r.status}`);
        const text = await r.text();
        if (restricted(text)) throw new Refused(`${url} answered with an access restriction page`);
        return text;
      } catch (e) {
        if (e instanceof Refused || e instanceof Final) throw e;
        error = e;
      }
    }
    throw error;
  }
  return {get, get requests() { return requests; }};
}

/** Where a redirect pointed, as the collector records it: the origin and a plain path, never the query. */
export function safeLocation(url, location) {
  if (!location) return null;
  let t;
  try { t = new URL(location, url); } catch { return 'invalid'; }
  return `${t.origin}${/^\/[a-zA-Z0-9/_.-]{0,180}$/.test(t.pathname) ? t.pathname : '/[path omitted]'}${t.search ? ' (query omitted)' : ''}`;
}

/**
 * Why a list page is not the page asked for, or null: it gives another page
 * number, or holds other than its share of the count (a full page but the
 * last, which holds what the count leaves for it).
 */
function pageOdd(html, size, n, source) {
  if (size.curr !== n) return `${source.id} page ${n}: the page says it is page ${size.curr ?? '(none)'}`;
  const held = listTemplateRows(html) || listRows(html, source.url).length;
  const share = n < size.pages ? size.limit : size.count - (size.pages - 1) * size.limit;
  if (held !== share) return `${source.id} page ${n}: ${held} rows on page ${n} of ${size.pages} of a list of ${size.count} (${size.limit} a page)`;
  return null;
}

function newState(end, from, ids, urls) {
  return {
    source: `${BASE} 航行警告 lists of the sea and inland bureaus (rows by the day the list gives, Beijing time)`,
    bureaus: ids, urls: Object.fromEntries(urls.map((u, i) => [ids[i], u])), from, end, next: end,
    lists: Object.fromEntries(ids.map((id) => [id, {page: 0, oldest: null, finished: false, seen: []}])),
    pending: [], recent: {}, skipped: [], unread: {window: '', stops: 0}, days: {}, done: false, stopped: null,
  };
}

/**
 * One run. Returns {days, rows, more, stopped, waiting, slept, state}. The
 * source's failures end the run with `stopped` set; days written are kept.
 */
export async function backfill({dir, search = client(), retry = false, waitMaxMs = 0, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), budgetMs = 240 * 60000, end = END_DAY, from = FROM_DAY, sources = bureaus(), code = process.env.GITHUB_SHA || null}) {
  let started = now();
  const chain = waitMaxMs > 0;
  let state = readState(dir) ?? newState(end, from, sources.map((s) => s.id), sources.map((s) => s.url));
  const out = {days: 0, rows: 0, more: false, stopped: null, waiting: false, alert: null};
  if (state.done) return {...out, alert: needsLook(state, started), state};
  // The first run counts its time without a day from its start.
  state.updatedAt ||= new Date(started).toISOString();
  state.skipped ||= [];
  state.unread ||= {window: '', stops: 0};
  state.failing ||= {};
  // An older state kept only the number of runs.
  for (const [u, f] of Object.entries(state.failing)) if (typeof f === 'number') state.failing[u] = {runs: f, since: new Date(started).toISOString()};
  if (state.bureaus.join(',') !== sources.map((s) => s.id).join(',')) throw new Error('The bureau list changed since the backfill began; see the README before going on.');
  // A list read from another address would take its pages for the old ones.
  state.urls ||= Object.fromEntries(sources.map((s) => [s.id, s.url]));
  const moved = sources.filter((s) => state.urls[s.id] !== s.url).map((s) => s.id);
  if (moved.length) throw new Error(`The list address of ${moved.join(', ')} changed since the backfill began; see the README before going on.`);
  const wait = waitAfterStop(state.stopped);
  const left = state.stopped && !(retry && wait !== Infinity) ? wait - (started - Date.parse(state.stopped.at)) : 0;
  if (left > 0) {
    // A run that is to fail for a look does not sleep first.
    const look = needsLook(state, started);
    if (chain && wait !== Infinity && !look) {
      const ms = Math.min(left, waitMaxMs);
      await sleep(ms);
      out.slept = ms;
      started = now();
    }
    if (!chain || wait === Infinity || left > waitMaxMs || look) {
      out.waiting = true;
      out.alert = needsLook(state, now());
      out.more = chain && wait !== Infinity && !out.alert;
      out.stopped = wait === Infinity ? `stopped after ${state.stopped.count} stops in a row: ${state.stopped.reason}` : null;
      return {...out, state};
    }
  }
  const over = () => now() - started > budgetMs;
  // A list's last page is read again before the next one when it was read in
  // an earlier run or more than REREAD_MS ago: rows removed above it would
  // otherwise move a row up past it.
  const fresh = {}, backs = {};
  // An article that turned the reader away: if the bureau's first list page
  // still reads, the answer is the article's own and is stored; if not, the
  // site is turning the reader away and the run stops.
  async function listStillReads(source) {
    try {
      const html = await search.get(source.url);
      return listRows(html, source.url).length > 0;
    } catch (e) {
      if (e instanceof Refused) throw e;
      return false;
    }
  }
  // Whether articles in general still read: the last article read is read
  // again. Without one, nothing shows that the failure is a single page's.
  // Whether the last article read still reads in full: true or false, or
  // null when its page could not be fetched (a 5xx, no answer).
  async function lastReadReads() {
    const last = state.lastRead;
    if (!last) return false;
    let html;
    try {
      html = await search.get(last.url, {article: true});
    } catch (e) {
      if (e instanceof Refused) throw e;
      return e instanceof Final ? false : null;
    }
    try {
      return (await articleRow(html, last, sources.find((s) => s.id === last.bureau) || sources[0], now())).status === 'read';
    } catch {
      return false;
    }
  }
  async function articlesStillRead() {
    return (await lastReadReads()) === true;
  }
  try {
    const pass = state.unread.passDay;
    if (pass != null && pass !== state.next) throw new Person(`unread.passDay is ${JSON.stringify(pass)}: it has to be the day the backfill stopped at, ${state.next}`);
    const robots = await search.get(`${BASE}/robots.txt`, {missingOk: true});
    if (robots !== null) {
      for (const p of ['/html/cnmsa/hxaq/article/', '/0123456789abcdef.jhtml', ...sources.flatMap((s) => [new URL(s.url).pathname, new URL(pageUrl(s.url, 2)).pathname])]) {
        if (!robotsAllows(robots, p)) throw new Refused(`robots.txt now disallows ${p}`);
      }
    }
    run: while (state.next >= state.from) {
      if (over()) { out.more = true; break; }
      // Every list read to its end and every row written: nothing older to read.
      if (sources.every((s) => state.lists[s.id].finished) && !state.pending.length) break;
      const day = state.next;
      // Read every list past this day.
      for (const source of sources) {
        const list = state.lists[source.id];
        // Past a day once the newest row of its last page is older: a row
        // dated out of order does not end the reading early.
        while (!list.finished && !((list.past ?? list.oldest) && (list.past ?? list.oldest) < day)) {
          if (over()) { out.more = true; break run; }
          const n = list.page > 0 && !(fresh[source.id] > now() - REREAD_MS) ? list.page : list.page + 1;
          let html, size, odd;
          // A page that is not the page asked for, or holds other than its
          // share of the count, is read again twice, then stops the run.
          for (let tries = 0; ; tries++) {
            try {
              html = await search.get(pageUrl(source.url, n));
              size = listSize(html);
            } catch (e) {
              if (e instanceof Final && e.status < 400) throw new Refused(`${e.message} (a list)`);
              // A static list (jx-local) answers 404 past its last page: if its
              // first page says it has fewer pages now, the list grew shorter.
              if (!(e instanceof Final && e.status === 404 && n > 1)) throw e;
              size = listSize(await search.get(source.url));
              if (!(size && n > size.pages)) throw e;
              break;
            }
            odd = size && n <= size.pages ? pageOdd(html, size, n, source) : null;
            if (!odd || tries >= 2) break;
          }
          if (odd) throw new Error(odd);
          fresh[source.id] = now();
          // Past the end of a list that has grown shorter: rows were removed
          // above, and rows not read yet may have moved up onto pages already
          // read. Go to the list's last page and, from there, back to a known
          // row, as for rows removed above. The site answers a page past the
          // last with the list's own count and no rows (2026-12-11).
          if (size && n > size.pages && n > 1) {
            // A list does not lose more pages than a run may go back: a page
            // that says so (an empty answer, a stale copy) is a failure.
            if (!size.count || n - 1 - size.pages > MAX_BACK) throw new Error(`${source.id} page ${n}: the list now says ${size.count} rows (${size.pages} pages), more pages fewer than a run goes back`);
            backs[source.id] = (backs[source.id] || 0) + 1;
            if (backs[source.id] > MAX_BACK) throw new Error(`${source.id}: went back ${MAX_BACK} pages in a row without finding a row read before`);
            list.page = Math.max(1, Math.min(size.pages, n - 1));
            delete fresh[source.id];
            writeState(dir, state);
            continue;
          }
          // Fewer rows than when the page before was read: rows were removed
          // above, and some may have moved up past that page. Read it again.
          if (size && n === list.page + 1 && n > 1 && list.count && size.count < list.count) {
            backs[source.id] = (backs[source.id] || 0) + 1;
            if (backs[source.id] > MAX_BACK) throw new Error(`${source.id}: page ${n} kept saying fewer rows (${size.count}) than page ${list.page} (${MAX_BACK} reads again in a row)`);
            list.count = size.count;
            delete fresh[source.id];
            writeState(dir, state);
            continue;
          }
          const rows = listRows(html, source.url);
          if (!rows.length) throw new Error(`${source.id} page ${n}: no rows read on a page the list counts`);
          // A page read again whose rows are none of them seen and no newer
          // than the newest row it held before: rows were removed above it and
          // some moved up past it, so go back a page before going on. (Rows
          // added on top move seen rows down instead.) Not the oldest row of
          // the list: a row dated out of order would hold that far back.
          const known = (r) => list.seen?.includes(r.url) || state.recent[r.url] || state.pending.some((p) => p.url === r.url);
          const dated = rows.filter((r) => r.date);
          const top = list.past ?? list.oldest;
          // Fewer rows than before is rows removed above, whatever the dates.
          const fewer = size && list.count && size.count < list.count;
          if (n === list.page && n > 1 && ((top && dated.length && dated.every((r) => r.date <= top)) || fewer) && !rows.some(known)) {
            backs[source.id] = (backs[source.id] || 0) + 1;
            if (backs[source.id] > MAX_BACK) throw new Error(`${source.id}: went back ${MAX_BACK} pages in a row without finding a row read before`);
            list.page = n - 1;
            delete fresh[source.id];
            writeState(dir, state);
            continue;
          }
          const pending = new Set(state.pending.map((p) => p.url));
          const seen = new Set(list.seen || []);
          const aside = (r, why) => {
            if (!state.skipped.some((x) => x.url === r.url)) state.skipped.push({bureau: source.id, page: n, url: r.url, title: r.title, raw: r.raw, date: r.date, ...(why ? {why} : {})});
          };
          // Rows newer than the end are the top of the list; one below a row
          // of the range is dated out of order. Rows older than the floor end
          // the list; one above a row of the range is dated out of order.
          let inRange = !!(list.oldest && list.oldest <= state.end);
          list.below ||= [];
          for (const r of rows) {
            // Kept aside, not read: a day file holds the rows of its day.
            if (!r.date) { aside(r); continue; }
            const had = pending.has(r.url) || seen.has(r.url) || state.recent[r.url];
            if (r.date > state.end) {
              if (inRange && !had) aside(r, 'dated after the end, below rows of the range');
              continue;
            }
            if (r.date < state.from) {
              if (!list.below.some((x) => x.url === r.url)) list.below.push({url: r.url, title: r.title, date: r.date});
              continue;
            }
            inRange = true;
            for (const b of list.below.splice(0)) aside(b, 'dated before the floor, above rows of the range');
            if (had) continue;
            state.pending.push({bureau: source.id, ...r});
            pending.add(r.url);
          }
          const dates = rows.map((r) => r.date).filter(Boolean).sort();
          if (dates.length && (!list.oldest || dates[0] < list.oldest)) list.oldest = dates[0];
          list.seen = [...new Set([...rows.map((r) => r.url), ...(list.seen || [])])].slice(0, SEEN_URLS);
          // Only a page past the last one read is progress: a page read again
          // after a step back does not end the steps back.
          if (n > list.page) backs[source.id] = 0;
          list.page = n;
          if (size) list.count = size.count;
          // A page of rows dated before the floor says nothing of the range.
          if (dates.length && dates[dates.length - 1] >= state.from) list.past = dates[dates.length - 1];
          // A list ends on its last page only: rows dated before the floor
          // do not end it.
          if (size && n >= size.pages) list.finished = true;
          writeState(dir, state);
        }
      }
      // Every list is past the day: write it.
      const take = state.pending.filter((p) => p.date >= day);
      // Counted before any article is read: a stop here costs no requests.
      const late = take.filter((p) => p.date > day).length;
      if (late > LATE_LIMIT) {
        const by = Object.entries(take.filter((p) => p.date > day).reduce((t, p) => ((t[p.bureau] = (t[p.bureau] || 0) + 1), t), {})).map(([b, k]) => `${b} ${k}`).join(', ');
        const dates = take.filter((p) => p.date > day).map((p) => p.date).sort();
        throw new Person(`${late} rows of ${day} came after their own day was written (${by}; ${dates[0]} to ${dates[dates.length - 1]}); a list is being read again`);
      }
      const rows = [];
      // Whether each article was read (r) or not (x), added to the window
      // once the day is written. 404, 410 and unreachable count as not read,
      // except on a day a person has looked at and let pass (unread.passDay).
      const passDay = state.unread.passDay === day;
      // A page the site serves with an empty body (status empty) is no
      // failure of the reader as long as the last article read still reads
      // in full: checked once a day, at the first such page; it counts
      // neither way then (e), and as not read otherwise. A fetch of the last
      // article that fails (5xx, no answer) settles nothing: the next empty
      // page checks again, three times a day at most.
      let emptyOk = null, emptyTries = 0;
      const checkEmpty = async (row) => {
        if (row.status !== 'empty' || emptyOk !== null || emptyTries >= 3) return;
        emptyTries++;
        emptyOk = await lastReadReads();
      };
      const mark = (row) => (row.status === 'read' ? 'r' : row.status === 'empty' && emptyOk ? 'e' : passDay ? '.' : 'x');
      let marks = '';
      // The first failure of an article this day, and failures in a row: the
      // day's other articles are read on, so that its failing articles count
      // their runs together, until three fail in a row.
      let failed = null, inRow = 0;
      for (const p of take) {
        // Out of time: leave the day to the next run rather than be cut off
        // before the commit. Its rows stay pending. Articles that failed on
        // the way make it a stop, with its wait.
        if (over()) {
          if (failed) throw failed;
          out.more = true;
          break run;
        }
        const source = sources.find((s) => s.id === p.bureau);
        const base = {bureau: p.bureau, url: p.url, listTitle: p.title, listDate: p.raw};
        let row;
        if (p.attachment) row = {...base, status: 'attachment'};
        else {
          let html = null;
          try {
            html = await search.get(p.url, {article: true});
            row = await articleRow(html, p, source, now());
          } catch (e) {
            if (e instanceof Final) row = {...base, status: `http-${e.status}`, ...(e.location ? {location: e.location} : {})};
            else if (e instanceof Refused) throw e;
            else {
              // An article that fails (5xx, no answer) in FAIL_RUNS runs over at
              // least FAIL_SPAN_MS, while its bureau's list and the last article
              // read still read, is stored as unreachable, so that one page does
              // not hold the whole backfill. A failure of articles in general
              // stops the backfill as any failure does.
              const f = state.failing[p.url] || {runs: 0, since: new Date(now()).toISOString()};
              f.runs++;
              if (!(f.runs >= FAIL_RUNS && now() - Date.parse(f.since) >= FAIL_SPAN_MS && (await listStillReads(source)) && (await articlesStillRead()))) {
                state.failing[p.url] = f;
                failed ||= e;
                // Three in a row: go on only while the last article read
                // still reads, or articles in general are failing.
                if (++inRow >= 3) {
                  if (!(await articlesStillRead())) throw e;
                  inRow = 0;
                }
                continue;
              }
              row = {...base, status: 'unreachable', error: String(e?.message || e).slice(0, 300)};
            }
          }
          inRow = 0;
          // Read this time: an article that only fails now and then does not
          // add up to unreachable. (Answers of the site are read again below.)
          if (!(row.status === 'unreachable' || row.status.startsWith('http-') || row.status === 'not-article')) delete state.failing[p.url];
          // A page that is gone stays gone; any other 3xx or 4xx, or a page
          // that is not an article, may be the site turning the reader away.
          const odd = (row.status.startsWith('http-') && !['http-404', 'http-410'].includes(row.status)) || row.status === 'not-article';
          if (odd && !(await listStillReads(source))) throw new Refused(`${p.url} answered ${row.status}, and the ${source.id} list does not read either`);
          if (html && ['no-body', 'parse-error', 'not-article'].includes(row.status)) row.html = String(html).slice(0, KEEP_HTML);
          if (row.status === 'read') state.lastRead = {bureau: p.bureau, url: p.url, title: p.title, date: p.date, raw: p.raw};
        }
        // 404 and 410 count as not read too: a site that loses its articles
        // all at once stops the backfill rather than fill days with them.
        if (row.status !== 'attachment') {
          await checkEmpty(row);
          marks += mark(row);
          const w = (state.unread.window + marks).slice(-UNREAD_WINDOW);
          const bad = w.split('x').length - 1;
          if (bad >= UNREAD_LIMIT) throw new Unread(`${bad} of the last ${w.length} articles were not read (day ${day}, at ${p.url}, ${row.status}); the parser or the site needs a look`);
        }
        if (p.date > day) row.late = true;
        row.readAt = new Date(now()).toISOString();
        rows.push(row);
      }
      if (failed) throw failed;
      // An article not read for an answer of the site (gone, turned away,
      // not an article) is read again after the rest of the day, so that a
      // site that answers so for a while does not leave it so for good.
      for (const [i, row] of rows.entries()) {
        if (!(row.status.startsWith('http-') || row.status === 'not-article')) continue;
        if (over()) {
          if (failed) throw failed;
          out.more = true; break run;
        }
        const p = take.find((x) => x.url === row.url);
        try {
          const html = await search.get(row.url, {article: true});
          const again = await articleRow(html, p, sources.find((s) => s.id === p.bureau), now());
          // Only an article now: anything else keeps the first answer.
          if (!['read', 'empty', 'no-body', 'parse-error'].includes(again.status)) continue;
          await checkEmpty(again);
          if (!['read', 'empty'].includes(again.status)) again.html = String(html).slice(0, KEEP_HTML);
          if (again.status === 'read') state.lastRead = {bureau: p.bureau, url: p.url, title: p.title, date: p.date, raw: p.raw};
          rows[i] = {...again, ...(row.late ? {late: true} : {}), readAt: new Date(now()).toISOString()};
        } catch (e) {
          // Any other answer keeps the first one; a failure (5xx, no answer)
          // holds the day as a failing article does, as long.
          if (e instanceof Refused) throw e;
          if (e instanceof Final) continue;
          const f = state.failing[row.url] || {runs: 0, since: new Date(now()).toISOString()};
          f.runs++;
          if (f.runs >= FAIL_RUNS && now() - Date.parse(f.since) >= FAIL_SPAN_MS && (await listStillReads(sources.find((s) => s.id === p.bureau))) && (await articlesStillRead())) continue;
          state.failing[row.url] = f;
          failed ||= e;
        }
      }
      if (failed) throw failed;
      marks = rows.filter((r) => r.status !== 'attachment').map(mark).join('');
      // Only a full checkout has the day files; the workflow's stage step is
      // what keeps the branch append only.
      const file = path.join(dir, dayPath(day));
      if (existsSync(file)) throw new Error(`${dayPath(day)} already exists`);
      mkdirSync(path.dirname(file), {recursive: true});
      writeFileSync(file, packDay(rows));
      const by = {}, status = {};
      for (const r of rows) { by[r.bureau] = (by[r.bureau] || 0) + 1; status[r.status] = (status[r.status] || 0) + 1; }
      // The commit of the code that read the day: the parser may change on main.
      state.days[day] = {rows: rows.length, by, status, ...(late ? {late} : {}), ...(code ? {code} : {})};
      for (const p of take) { state.recent[p.url] = day; delete state.failing[p.url]; }
      const keep = addDays(day, RECENT_DAYS);
      for (const [u, d] of Object.entries(state.recent)) if (d > keep) delete state.recent[u];
      state.pending = state.pending.filter((p) => p.date < day);
      const w = (state.unread.window + marks).slice(-UNREAD_WINDOW);
      state.unread.window = w;
      if (w.length === UNREAD_WINDOW && w.split('x').length - 1 <= 2) state.unread.stops = 0;
      // The day let pass takes the unread marks before it along: they made
      // the stop it was let past for.
      if (passDay) {
        delete state.unread.passDay;
        state.unread.window = w.replaceAll('x', '.');
      }
      state.next = addDays(day, -1);
      state.stopped = null;
      state.updatedAt = new Date(now()).toISOString();
      writeState(dir, state);
      out.days++; out.rows += rows.length;
    }
    if (state.next < state.from || (sources.every((s) => state.lists[s.id].finished) && !state.pending.length)) { state.done = true; out.more = false; }
  } catch (e) {
    const refused = e instanceof Refused, unread = e instanceof Unread;
    const retryNow = !refused && !unread && out.days > 0;
    let count = (state.stopped?.count || 0) + 1;
    if (unread) {
      // Days written in between do not reset this count; a clean stretch of articles does.
      // The window keeps the days written, so a run that goes on after the
      // wait stops again at the same article unless it now reads.
      state.unread.stops = (state.unread.stops || 0) + 1;
      count = Math.max(count, state.unread.stops);
    }
    out.stopped = `${refused ? 'refused' : 'failed'}: ${e.message}`;
    // A stop only a person can end: a wrong state, or unread articles that
    // stopped the backfill again at the same place after the wait.
    const person = e instanceof Person || (unread && state.unread.stops >= 2);
    state.stopped = {at: new Date(now()).toISOString(), reason: out.stopped, refused, retryNow, ...(unread ? {unread: true} : {}), ...(person ? {person: true} : {}), count};
    out.more = chain ? state.stopped.count < MAX_STOPS : retryNow;
  }
  out.alert = needsLook(state, now());
  if (out.alert) out.more = false;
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
  if (a.retry !== undefined && !['true', 'false'].includes(a.retry)) throw new Error(`Bad --retry ${a.retry}`);
  const waitMax = Number(a['wait-max'] || 0);
  if (!(waitMax >= 0)) throw new Error(`Bad --wait-max ${a['wait-max']}`);
  const search = client();
  const r = await backfill({dir: a.dir, search, retry: a.retry === 'true', waitMaxMs: waitMax * 60000, budgetMs: Number(a.minutes || 240) * 60000});
  const s = r.state;
  const lines = [
    ...(r.slept ? [`Slept ${Math.round(r.slept / 60000)} minutes of the wait after the stop at ${s.stopped?.at}.`] : []),
    r.waiting ? `Past China MSA warnings: waiting after the last stop (${s.stopped?.at}).` : `Past China MSA warnings: ${r.days} days, ${r.rows} rows read in ${search.requests} requests.`,
    `From ${s.from} to ${s.end}, next ${s.next}${s.done ? ' (done)' : ''}; ${s.pending.length} listed rows waiting for their day; ${s.skipped?.length || 0} undated rows set aside.`,
    `Rows so far by status: ${Object.entries(Object.values(s.days).reduce((t, d) => { for (const [k, v] of Object.entries(d.status || {})) t[k] = (t[k] || 0) + v; return t; }, {})).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.`,
    ...(r.stopped ? [`Stopped: ${r.stopped}`] : []),
    ...(r.alert ? [`Needs a look: ${r.alert}`] : []),
  ];
  console.log(lines.join('\n'));
  if (a.summary) appendFileSync(a.summary, lines.join('\n\n') + '\n');
  if (r.alert) console.log(`::error::Past China MSA warnings need a look: ${r.alert}`);
  else if (r.stopped) console.log(`::warning::${r.stopped}`);
  if (a.output) appendFileSync(a.output, `days=${r.days}\nslept=${Math.round((r.slept || 0) / 60000)}\nmore=${r.more}\ndone=${s.done}\nstopped=${r.stopped ? 'true' : 'false'}\nalert=${r.alert ? 'true' : 'false'}\n`);
}
