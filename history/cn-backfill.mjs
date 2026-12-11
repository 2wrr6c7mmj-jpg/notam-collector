// Reads the past navigational warnings of the China MSA sea bureaus
// (history/cn-msa.mjs) into day files on the `history-navwarn` branch, newest
// day first, from END_DAY back to FROM_DAY (Beijing days, as the lists date
// them). One request at a time, GAP_MS apart.
//
// The lists are newest first, 20 rows a page. A day is written once every
// bureau's list has been read past it (to a row of an earlier day), so the
// day file holds every warning the lists date on that day. Rows that move
// down the lists while they are read (new warnings are added on top) come
// again on a later page; they are dropped by URL (the URLs of each list's
// last page read, and of the days written lately). A row dated after a day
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
import {BASE, USER_AGENT, bureaus, pageUrl, listSize, listRows, restricted, articleRow, dayPath, packDay, addDays} from './cn-msa.mjs';

/** The live collector reads the same site from the same kind of address: go slowly. */
export const GAP_MS = 5000;
export const RETRY_WAITS_MS = [30000, 120000];
/** Two years back from the start of the backfill (2026-12-11), from the first of the month. */
export const FROM_DAY = '2024-12-01';
/** The archive of published snapshots starts on 2026-12-02; two days of overlap. */
export const END_DAY = '2026-12-03';
export const STATE_PATH = 'v1/state.json';
/** URLs of written days are kept this many days above the day being read, to drop rows that move down the lists. */
export const RECENT_DAYS = 45;
/** After a stop, runs wait 3 h, doubling to 24 h (at least 24 h after a refusal); after MAX_STOPS stops in a row the backfill stays stopped. */
export const BACKOFF_MS = 3 * 3600000;
export const MAX_BACKOFF_MS = 24 * 3600000;
export const MAX_STOPS = 8;

/** The source said no (401, 403, 429, a restriction page; for an article also a redirect, another 4xx than 404 and 410, or a page that is not an article): runs wait a day. */
export class Refused extends Error {}
/** An answer a retry would not change (a 3xx or another 4xx): a list stops the run; an article 404 or 410 is stored as such. */
export class Final extends Error {
  constructor(message, status) { super(message); this.status = status; }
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
  async function get(url, {missingOk = false} = {}) {
    let error;
    for (let i = 0; i <= waits.length; i++) {
      if (i) await sleep(waits[i - 1]);
      try {
        await pace();
        const r = await fetcher(url, {headers: {'user-agent': USER_AGENT}, redirect: 'manual', signal: AbortSignal.timeout(60000)});
        if (missingOk && r.status === 404) return null;
        if ([401, 403, 429].includes(r.status)) throw new Refused(`${url} answered ${r.status}`);
        if (r.status >= 300 && r.status < 500) throw new Final(`${url} answered ${r.status}`, r.status);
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

function newState(end, from, ids) {
  return {
    source: `${BASE} 航行警告 lists of the sea bureaus (rows by the day the list gives, Beijing time)`,
    bureaus: ids, from, end, next: end,
    lists: Object.fromEntries(ids.map((id) => [id, {page: 0, oldest: null, finished: false, seen: []}])),
    pending: [], recent: {}, skipped: [], days: {}, done: false, stopped: null,
  };
}

/**
 * One run. Returns {days, rows, more, stopped, waiting, slept, state}. The
 * source's failures end the run with `stopped` set; days written are kept.
 */
export async function backfill({dir, search = client(), retry = false, waitMaxMs = 0, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), budgetMs = 240 * 60000, end = END_DAY, from = FROM_DAY, sources = bureaus()}) {
  let started = now();
  const chain = waitMaxMs > 0;
  let state = readState(dir) ?? newState(end, from, sources.map((s) => s.id));
  const out = {days: 0, rows: 0, more: false, stopped: null, waiting: false};
  if (state.done) return {...out, state};
  state.skipped ||= [];
  if (state.bureaus.join(',') !== sources.map((s) => s.id).join(',')) throw new Error('The bureau list changed since the backfill began; see the README before going on.');
  const wait = waitAfterStop(state.stopped);
  const left = state.stopped && !(retry && wait !== Infinity) ? wait - (started - Date.parse(state.stopped.at)) : 0;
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
  const over = () => now() - started > budgetMs;
  // Each run reads a list's last page again before going on: rows removed
  // from the list since the last run would otherwise move a row up past it.
  const resumed = new Set();
  try {
    const robots = await search.get(`${BASE}/robots.txt`, {missingOk: true});
    if (robots !== null) {
      for (const p of ['/html/cnmsa/hxaq/article/', ...sources.map((s) => new URL(s.url).pathname)]) {
        if (!robotsAllows(robots, p)) throw new Refused(`robots.txt now disallows ${p}`);
      }
    }
    run: while (state.next >= state.from) {
      if (over()) { out.more = true; break; }
      const day = state.next;
      // Read every list past this day.
      for (const source of sources) {
        const list = state.lists[source.id];
        while (!list.finished && !(list.oldest && list.oldest < day)) {
          if (over()) { out.more = true; break run; }
          const n = list.page > 0 && !resumed.has(source.id) ? list.page : list.page + 1;
          resumed.add(source.id);
          const html = await search.get(pageUrl(source.url, n));
          const size = listSize(html);
          const rows = listRows(html, source.url);
          if (!rows.length) {
            if (size && n > size.pages) { list.finished = true; break; }
            throw new Error(`${source.id} page ${n}: no rows read on a page the list counts`);
          }
          const pending = new Set(state.pending.map((p) => p.url));
          const seen = new Set(list.seen || []);
          for (const r of rows) {
            if (!r.date) {
              // Kept aside, not read: a day file holds the rows of its day.
              if (!state.skipped.some((x) => x.url === r.url)) state.skipped.push({bureau: source.id, page: n, url: r.url, title: r.title, raw: r.raw});
              continue;
            }
            if (r.date < state.from || r.date > state.end) continue;
            if (pending.has(r.url) || seen.has(r.url) || state.recent[r.url]) continue;
            state.pending.push({bureau: source.id, ...r});
            pending.add(r.url);
          }
          const dates = rows.map((r) => r.date).filter(Boolean).sort();
          if (dates.length && (!list.oldest || dates[0] < list.oldest)) list.oldest = dates[0];
          list.seen = rows.map((r) => r.url);
          list.page = n;
          const oldest = dates[0];
          if ((oldest && oldest < state.from) || (size && n >= size.pages)) list.finished = true;
          writeState(dir, state);
        }
      }
      // Every list is past the day: write it.
      const take = state.pending.filter((p) => p.date >= day);
      const rows = [];
      for (const p of take) {
        const source = sources.find((s) => s.id === p.bureau);
        const base = {bureau: p.bureau, url: p.url, listTitle: p.title, listDate: p.raw};
        let row;
        if (p.attachment) row = {...base, status: 'attachment'};
        else {
          try {
            const html = await search.get(p.url);
            row = await articleRow(html, p, source, now());
          } catch (e) {
            if (!(e instanceof Final)) throw e;
            // A page that is gone stays gone; any other 3xx or 4xx may be the
            // site turning the reader away, which a stored row would hide.
            if (![404, 410].includes(e.status)) throw new Refused(e.message);
            row = {...base, status: `http-${e.status}`};
          }
          if (row.status === 'not-article') throw new Refused(`${p.url} answered with a page that is not an article`);
        }
        if (p.date > day) row.late = true;
        row.readAt = new Date(now()).toISOString();
        rows.push(row);
      }
      // Only a full checkout has the day files; the workflow's stage step is
      // what keeps the branch append only.
      const file = path.join(dir, dayPath(day));
      if (existsSync(file)) throw new Error(`${dayPath(day)} already exists`);
      mkdirSync(path.dirname(file), {recursive: true});
      writeFileSync(file, packDay(rows));
      const by = {};
      for (const r of rows) by[r.bureau] = (by[r.bureau] || 0) + 1;
      state.days[day] = {rows: rows.length, by, ...(rows.some((r) => r.late) ? {late: rows.filter((r) => r.late).length} : {})};
      for (const p of take) state.recent[p.url] = day;
      const keep = addDays(day, RECENT_DAYS);
      for (const [u, d] of Object.entries(state.recent)) if (d > keep) delete state.recent[u];
      state.pending = state.pending.filter((p) => p.date < day);
      state.next = addDays(day, -1);
      state.stopped = null;
      state.updatedAt = new Date(now()).toISOString();
      writeState(dir, state);
      out.days++; out.rows += rows.length;
    }
    if (state.next < state.from) { state.done = true; out.more = false; }
  } catch (e) {
    const refused = e instanceof Refused;
    const retryNow = !refused && out.days > 0;
    out.stopped = `${refused ? 'refused' : 'failed'}: ${e.message}`;
    state.stopped = {at: new Date(now()).toISOString(), reason: out.stopped, refused, retryNow, count: (state.stopped?.count || 0) + 1};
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
  if (a.retry !== undefined && !['true', 'false'].includes(a.retry)) throw new Error(`Bad --retry ${a.retry}`);
  const waitMax = Number(a['wait-max'] || 0);
  if (!(waitMax >= 0)) throw new Error(`Bad --wait-max ${a['wait-max']}`);
  const search = client();
  const r = await backfill({dir: a.dir, search, retry: a.retry === 'true', waitMaxMs: waitMax * 60000, budgetMs: Number(a.minutes || 240) * 60000});
  const s = r.state;
  const lines = [
    ...(r.slept ? [`Slept ${Math.round(r.slept / 60000)} minutes of the wait after the stop at ${s.stopped?.at}.`] : []),
    r.waiting ? `Past China MSA warnings: waiting after the last stop (${s.stopped?.at}).` : `Past China MSA warnings: ${r.days} days, ${r.rows} rows read in ${search.requests} requests.`,
    `From ${s.from} to ${s.end}, next ${s.next}${s.done ? ' (done)' : ''}; ${s.pending.length} listed rows waiting for their day.`,
    ...(r.stopped ? [`Stopped: ${r.stopped}`] : []),
  ];
  console.log(lines.join('\n'));
  if (a.summary) appendFileSync(a.summary, lines.join('\n\n') + '\n');
  if (r.stopped) console.log(`::warning::${r.stopped}`);
  if (a.output) appendFileSync(a.output, `days=${r.days}\nslept=${Math.round((r.slept || 0) / 60000)}\nmore=${r.more}\ndone=${s.done}\nstopped=${r.stopped ? 'true' : 'false'}\n`);
}
