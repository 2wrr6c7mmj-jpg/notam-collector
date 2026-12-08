// The collection clock: one long run that starts the collection and the
// HYDROPAC copy job on time, then hands over to the next run of itself.
//
// GitHub drops most scheduled runs of this repository (2026-12-02: the
// collection's three schedules started 3 times in 15 hours), so the
// collection was hours out of date. A run started by the API
// (workflow_dispatch with the job's token) does start, so this clock starts
// the work itself: every 2 hours at UTC even hours :35 (as the collection's
// own schedule meant: done before NOTAM Watch publishes at odd hours :13),
// and the copy job every 20 minutes. The schedules stay as a fallback when
// the chain is broken; the collection's concurrency group and its 100-minute
// check keep the two from collecting twice.
//
// The clock also starts the recorder of published snapshots (archive.yml)
// after each publication of NOTAM Watch (UTC odd hours :13), because a
// publication can only be read until the next one replaces it and the
// recorder's own schedule started 22 times in the 5 days 2026-12-03 to 12-07
// (120 were due). The clock reads the archive's newest point from GitHub, not
// the site: it starts the recorder when that point is older than the latest
// publication, and again every 45 minutes until it is not. A clock run does
// not know what the run before it started, so a handover while a publication
// is not recorded adds one start. A failure that passes (a 5xx, a timeout, a
// rate limit) is tried again on the next round or when the limit ends, so
// recording goes on as soon as GitHub does. An answer that waiting does not
// change (a 4xx such as 422 or 404) is tried on three rounds, then once every
// 45 minutes until a round succeeds. The recorder's failures are counted
// apart and do not fail the clock's run.
//
// This file imports nothing from the repository: collect.yml checks out this
// one file for `kick`.
//
//   node tools/collect-clock.mjs run       (GH_TOKEN, GITHUB_REPOSITORY)
//   node tools/collect-clock.mjs handover
//   node tools/collect-clock.mjs kick      (from collect.yml)
import {appendFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const MINUTE = 60000, HOUR = 60 * MINUTE;
export const SLOT_EVERY = 2 * HOUR, SLOT_OFFSET = 35 * MINUTE;   // UTC even hours :35
export const COLLECT_DUE = 100 * MINUTE;    // the collection's own "recent" window
export const COLLECT_RETRY = 30 * MINUTE;   // a start for a slot is repeated once after this, if still not covered
export const MIRROR_EVERY = 20 * MINUTE;    // the copy job limits its own requests to NGA
export const PUBLISH_EVERY = 2 * HOUR, PUBLISH_OFFSET = 73 * MINUTE;   // NOTAM Watch publishes at UTC odd hours :13
export const ARCHIVE_AFTER = 12 * MINUTE;   // a publication is live about 3 minutes after it starts
export const ARCHIVE_RETRY = 45 * MINUTE;   // the recorder is started again after this while the publication is not recorded
export const ARCHIVE_FAILURES = 3;          // from this many rounds answered with a 4xx that waiting does not change, the next try waits ARCHIVE_RETRY
export const RUN_MS = 330 * MINUTE;         // 5 h 30 min (the job limit is 6 h)
export const CHECK_EVERY = 5 * MINUTE;
const ACTIVE = ['queued', 'in_progress', 'waiting', 'pending', 'requested'];

/** The latest collection slot at or before now. */
export function lastSlot(now) {
  return Math.floor((now - SLOT_OFFSET) / SLOT_EVERY) * SLOT_EVERY + SLOT_OFFSET;
}
/**
 * Start the collection when the latest slot is not covered by a collection
 * (the data branch was last written before it), the last collection is at
 * least COLLECT_DUE old, none is running or waiting, and this slot was not
 * started in the last COLLECT_RETRY.
 */
export function collectionDue({now, lastCollectionAt, active, lastStartFor}) {
  if (active) return false;
  const slot = lastSlot(now);
  if (Number.isFinite(lastCollectionAt) && (lastCollectionAt >= slot || now - lastCollectionAt < COLLECT_DUE)) return false;
  if (lastStartFor && lastStartFor.slot === slot && now - lastStartFor.at < COLLECT_RETRY) return false;
  return true;
}

/** The start of NOTAM Watch's latest publication (UTC odd hours :13) at or before now. */
export function lastPublication(now) {
  return Math.floor((now - PUBLISH_OFFSET) / PUBLISH_EVERY) * PUBLISH_EVERY + PUBLISH_OFFSET;
}
/**
 * What to do about the recorder at `now`, for the latest publication that is
 * at least ARCHIVE_AFTER old. `start`: the archive's newest point was built
 * before that publication began and the recorder was not started for it in
 * the last ARCHIVE_RETRY (3 starts for one publication in one run of the
 * clock). `next`: when to look again: for the repeat, or once the next
 * publication is due.
 */
export function archiveStep({now, lastRecordedAt, lastStartFor}) {
  const publication = lastPublication(now - ARCHIVE_AFTER), nextDue = publication + PUBLISH_EVERY + ARCHIVE_AFTER;
  if (Number.isFinite(lastRecordedAt) && lastRecordedAt >= publication) return {publication, start: false, next: nextDue};
  const waiting = Boolean(lastStartFor) && lastStartFor.publication === publication && now - lastStartFor.at < ARCHIVE_RETRY;
  return {publication, start: !waiting, next: Math.min((waiting ? lastStartFor.at : now) + ARCHIVE_RETRY, nextDue)};
}

export function github({token, repo, api = 'https://api.github.com', fetcher = fetch}) {
  const call = async (method, path, body) => {
    const response = await fetcher(`${api}/repos/${repo}${path}`, {method, headers: {Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(body ? {'Content-Type': 'application/json'} : {})}, ...(body ? {body: JSON.stringify(body)} : {}), signal: AbortSignal.timeout(20000)});
    if (response.status === 401 || response.status === 403 || response.status === 429) {
      // A rate limit (primary or secondary) is a 403 or 429 with Retry-After or
      // x-ratelimit-remaining: 0. It passes; only a refusal of the token stops the clock.
      const retryAfter = Number(response.headers.get('retry-after')), reset = Number(response.headers.get('x-ratelimit-reset'));
      const limited = response.status === 429 || response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0';
      const e = Object.assign(new Error(`GitHub ${limited ? 'rate limit' : 'refused'} (HTTP ${response.status})`), {status: response.status});
      if (limited) e.retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Number.isFinite(reset) && reset > 0 ? Math.max(0, reset * 1000 - Date.now()) : CHECK_EVERY;
      else e.refused = true;
      throw e;
    }
    if (!response.ok) throw Object.assign(new Error(`GitHub HTTP ${response.status}`), {status: response.status});
    return response.status === 204 ? null : response.json();
  };
  return {
    /** Time of the data branch's last commit (each collection writes one); null when there is none. */
    async lastCollectionAt() {
      try { const b = await call('GET', '/branches/data'); return Date.parse(b.commit.commit.committer.date); }
      catch (e) { if (/HTTP 404/.test(e.message)) return null; throw e; }
    },
    /** When the archive's newest point was built (v1/latest.json on the archive branch); null when there is none. */
    async lastRecordedAt() {
      try { const file = await call('GET', '/contents/v1/latest.json?ref=archive'); return Date.parse(JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')).buildAt); }
      catch (e) { if (/HTTP 404/.test(e.message)) return null; throw e; }
    },
    /** Whether a run of the workflow is waiting or running (besides `except`). */
    async active(workflow, except) {
      for (const status of ACTIVE) {
        const r = await call('GET', `/actions/workflows/${workflow}/runs?status=${status}&per_page=20`);
        if ((r.workflow_runs || []).some(run => String(run.id) !== String(except))) return true;
      }
      return false;
    },
    async dispatch(workflow, inputs) { await call('POST', `/actions/workflows/${workflow}/dispatches`, {ref: 'main', ...(inputs ? {inputs} : {})}); },
  };
}

/**
 * One run of the clock. Returns counts; throws when GitHub refuses the token (no handover then).
 * `archive`: also start the recorder (the `run` command asks for it unless ARCHIVE_CLOCK is off).
 */
export async function runClock({gh, clock = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), runMs = RUN_MS, mirror = true, archive = false, log = console.log}) {
  const start = clock();
  let lastStartFor = null, nextCheck = start, nextMirror = start;
  let lastArchiveFor = null, nextArchive = start, settledAnswers = 0;
  const counts = {collections: 0, mirrors: 0, archives: 0, failures: 0, archiveFailures: 0};
  // The recorder's failures are counted apart: `failures` (which fails the run
  // when over 20) stays the collection's and the copy job's.
  const failed = (error, recorder = false) => {
    counts[recorder ? 'archiveFailures' : 'failures']++;
    // Wait out a rate limit (at most an hour, and not past the run's end,
    // so the job does not time out before the handover) before the next call.
    // The token is one: a limit met by any part holds back all three.
    if (error.retryAfterMs) { const until = Math.min(clock() + Math.min(error.retryAfterMs, HOUR), start + runMs); nextCheck = Math.max(nextCheck, until); nextMirror = Math.max(nextMirror, until); nextArchive = Math.max(nextArchive, until); }
    log(`::warning title=collection clock::${recorder ? 'archive: ' : ''}${String(error.message).slice(0, 200)}`);
  };
  while (clock() - start < runMs) {
    const now = clock();
    try {
      if (now >= nextCheck) {
        nextCheck = now + CHECK_EVERY;
        const lastCollectionAt = await gh.lastCollectionAt();
        if (collectionDue({now, lastCollectionAt, active: false, lastStartFor}) && !(await gh.active('collect.yml'))) {
          await gh.dispatch('collect.yml', {if_due: 'true'});
          lastStartFor = {slot: lastSlot(now), at: now};
          counts.collections++;
          log(`collect: last collection ${lastCollectionAt ? Math.round((now - lastCollectionAt) / MINUTE) + ' min ago' : 'none'}, started collect.yml`);
        }
      }
      if (mirror && now >= nextMirror) {
        nextMirror = now + MIRROR_EVERY;
        if (!(await gh.active('hydropac-mirror.yml'))) { await gh.dispatch('hydropac-mirror.yml'); counts.mirrors++; }
      }
    } catch (error) {
      if (error.refused) throw error;
      failed(error);
    }
    // The recorder comes after the collection and the copy job, on the rounds
    // they wake the clock for (it adds no wake), and its calls never stop the
    // clock: a refusal ends only the recorder's starts for this run.
    if (archive && now >= nextArchive) {
      try {
        nextArchive = now + CHECK_EVERY;   // after a failed call: the next round
        const lastRecordedAt = await gh.lastRecordedAt();
        const step = archiveStep({now, lastRecordedAt, lastStartFor: lastArchiveFor});
        if (step.start) {
          // No check for a waiting run: the recorder's concurrency group keeps
          // one, and a run that finds the snapshot recorded reads only the manifest.
          await gh.dispatch('archive.yml', {clock: 'true'});
          lastArchiveFor = {publication: step.publication, at: now};
          counts.archives++;
          log(`archive: newest point ${Number.isFinite(lastRecordedAt) ? new Date(lastRecordedAt).toISOString() : 'none'}, publication of ${new Date(step.publication).toISOString().slice(0, 16)}Z, started archive.yml`);
        }
        nextArchive = step.next;
        settledAnswers = 0;
      } catch (error) {
        failed(error, true);
        // An answer that waiting does not change (a 4xx that is neither a
        // refusal nor a rate limit: a start answered with 422 by an
        // archive.yml without the input `clock`, a 404) is counted, until a
        // round succeeds: from the third such round, the next try waits
        // ARCHIVE_RETRY (about 10 tries in a run, not one on every round).
        // A 5xx, a timeout and a rate limit are not counted: the next try is
        // the next round, or when the limit ends, so an outage that ends is
        // not followed by a wait in which a publication could be replaced.
        if (error.refused) nextArchive = Infinity;
        else if (error.status >= 400 && error.status < 500 && !error.retryAfterMs && ++settledAnswers >= ARCHIVE_FAILURES) nextArchive = Math.max(nextArchive, now + ARCHIVE_RETRY);
      }
    }
    await sleep(Math.max(1000, Math.min(nextCheck, mirror ? nextMirror : nextCheck, start + runMs) - clock()));
  }
  return counts;
}

/**
 * From the end of a collection: start the clock when none is running or
 * waiting, so a broken chain is picked up within two hours, not three.
 */
export async function kick({gh, log = console.log}) {
  if (await gh.active('collect-clock.yml')) { log('The collection clock is running or waiting.'); return false; }
  await gh.dispatch('collect-clock.yml');
  log('Started the collection clock.');
  return true;
}
/** Start the next run of the clock, unless one is already waiting (the concurrency group keeps one running). */
export async function handover({gh, self, log = console.log}) {
  if (await gh.active('collect-clock.yml', self)) { log('A clock run is already waiting; no handover.'); return false; }
  await gh.dispatch('collect-clock.yml');
  return true;
}

/**
 * The `run` command. Returns the exit code. A clock that ran its full time
 * writes CLOCK_RAN=1 to $GITHUB_ENV, so a run that failed only on rate limits
 * still hands over; a clock that stopped early (a startup error) does not, and
 * a refused token also writes CLOCK_REFUSED=1.
 */
export async function clockCommand({gh, env = process.env, log = console.log, run = runClock}) {
  try {
    const off = name => String(env[name] || '').trim().toLowerCase() === 'off';
    const counts = await run({gh, runMs: Number(env.RUN_MINUTES || 330) * MINUTE, mirror: !off('NGA_HYDROPAC'), archive: !off('ARCHIVE_CLOCK'), log});
    // The clock ran its full time: hand over even if it fails below.
    if (env.GITHUB_ENV) appendFileSync(env.GITHUB_ENV, 'CLOCK_RAN=1\n');
    log(`::notice title=collection clock::collection started ${counts.collections} times, copy job ${counts.mirrors} times, recorder ${counts.archives ?? 0} times, failures ${counts.failures}, recorder failures ${counts.archiveFailures ?? 0}`);
    if (counts.failures > 20) { log('::error title=collection clock::too many failures'); return 1; }
    return 0;
  } catch (error) {
    if (!error?.refused) throw error;
    if (env.GITHUB_ENV) appendFileSync(env.GITHUB_ENV, 'CLOCK_REFUSED=1\n');
    log(`::error title=collection clock::${error.message}: the token was refused; no handover`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const gh = github({token: process.env.GH_TOKEN, repo: process.env.GITHUB_REPOSITORY, api: process.env.GITHUB_API_URL || 'https://api.github.com'});
  if (process.argv[2] === 'handover') await handover({gh, self: process.env.GITHUB_RUN_ID});
  else if (process.argv[2] === 'kick') await kick({gh});
  else process.exitCode = await clockCommand({gh});
}
