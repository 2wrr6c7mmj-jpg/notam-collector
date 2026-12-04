// Scheduled copy of the NGA HYDROPAC in-force list.
//
// msi.nga.mil's name resolution is down most of the day and comes back for
// short spells. The list changes once a day (about 14:29Z), so one read a day
// is enough. This job runs every 20 minutes for a few minutes: it tries name
// resolution at intervals and, once it resolves, reads the list once (the
// published address, then the maintenance address). A list that passes the
// same checks as the collector's is kept verbatim with its fetch time and
// address, in a directory the workflow commits to its own branch. The
// collector reads that copy only when its own requests fail.
//
//   node --no-warnings --experimental-transform-types --import ./runtime/register.mjs \
//        tools/hydropac-mirror.mjs --dir <checkout of the mirror branch>
import {readFileSync, writeFileSync, renameSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {lookup as dnsLookup} from 'node:dns/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {
  HYDROPAC_PRIMARY_URL, HYDROPAC_FALLBACK_URL, HYDROPAC_MAX_BYTES, HYDROPAC_DIAG_KEEP, splitHydropacList, hydropacCollectionEnabled, isHydropacUrl,
  peekBody, hydropacFailure, diagnosticHead,
} from '../site/lib/nga-hydropac.ts';

export const MIRROR_HOST = 'msi.nga.mil';
export const MIRROR_FILES = {list: 'DailyMemPAC.txt', meta: 'meta.json', attempts: 'attempts.json'};
// The day of the list: from 14:35Z, a few minutes after NGA's daily update.
export const CYCLE_START_UTC_MINUTES = 14 * 60 + 35;
// Requests to NGA per day of the list: at most this many attempts, each the
// published address and, if that fails, the maintenance address. A day with
// a successful read makes no further requests.
export const MAX_ATTEMPTS_PER_CYCLE = 6;
const REQUEST_MS = 20000, DAY = 86400000;

export function cycleStart(now) {
  const day = Math.floor(now / DAY) * DAY, start = day + CYCLE_START_UTC_MINUTES * 60000;
  return now >= start ? start : start - DAY;
}
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
function writeAtomic(file, text) { writeFileSync(file + '.tmp', text); renameSync(file + '.tmp', file); }

/** The copy kept in `dir`, checked against its own record; null if absent or inconsistent. */
export function readHydropacMirror(dir) {
  if (!dir || !existsSync(path.join(dir, MIRROR_FILES.list))) return null;
  const meta = readJson(path.join(dir, MIRROR_FILES.meta));
  let text;
  try { text = readFileSync(path.join(dir, MIRROR_FILES.list), 'utf8'); } catch { return null; }
  if (meta?.schemaVersion !== 1 || !isHydropacUrl(meta.url) || meta.sha256 !== sha256(text) || meta.bytes !== Buffer.byteLength(text)) return null;
  return {text, meta: {schemaVersion: 1, url: meta.url, fetchedAt: meta.fetchedAt, asOf: meta.asOf, sha256: meta.sha256, bytes: meta.bytes}};
}

async function readCapped(response, cap) {
  if (Number(response.headers.get('content-length')) > cap) { await response.body?.cancel(); throw Error('too large'); }
  const reader = response.body?.getReader(); if (!reader) throw Error('no body');
  const chunks = []; let size = 0;
  for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > cap) { await reader.cancel(); throw Error('too large'); } chunks.push(part.value); }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * One run. Returns what happened: stopped, current (today's list is already
 * kept), limit (today's attempts are used up), unresolved, unchanged,
 * updated or failed. Writes files only when an attempt is made (attempts)
 * or the list changed (list and meta).
 */
export async function runHydropacMirror({dir, lookup = host => dnsLookup(host), fetcher = fetch, clock = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), runMs = 4 * 60000, intervalMs = 30000, env = process.env}) {
  if (!hydropacCollectionEnabled(env)) return {action: 'stopped'};
  const meta = readJson(path.join(dir, MIRROR_FILES.meta)), counts = readJson(path.join(dir, MIRROR_FILES.attempts));
  const cycle = cycleStart(clock());
  if (meta?.schemaVersion === 1 && Number.isSafeInteger(meta.fetchedAt) && meta.fetchedAt >= cycle) return {action: 'current'};
  const used = counts?.schemaVersion === 1 && counts.cycle === cycle && Number.isSafeInteger(counts.count) ? counts.count : 0;
  if (used >= MAX_ATTEMPTS_PER_CYCLE) return {action: 'limit'};
  // Name resolution first, at intervals; no request is made while it fails.
  const end = clock() + runMs;
  let lookups = 0, resolved = false;
  while (!resolved && clock() < end) {
    lookups++;
    try { await lookup(MIRROR_HOST); resolved = true; } catch { if (clock() + intervalMs < end) await sleep(intervalMs); else break; }
  }
  if (!resolved) return {action: 'unresolved', lookups};
  // What failed requests answered (the last few, across days) stays in attempts.json for the operators.
  const recent = Array.isArray(counts?.recent) ? counts.recent.slice(-HYDROPAC_DIAG_KEEP) : [];
  const writeAttempts = () => writeAtomic(path.join(dir, MIRROR_FILES.attempts), JSON.stringify({schemaVersion: 1, cycle, count: used + 1, recent: recent.slice(-HYDROPAC_DIAG_KEEP)}) + '\n');
  writeAttempts();
  const failures = [];
  for (const url of [HYDROPAC_PRIMARY_URL, HYDROPAC_FALLBACK_URL]) {
    const now = clock();
    let response = null, text = null;
    try {
      try { response = await fetcher(url, {method: 'GET', redirect: 'manual', headers: {Accept: 'text/plain'}, signal: AbortSignal.timeout(REQUEST_MS)}); }
      catch (error) { throw Object.assign(Error('connect: ' + (error?.cause?.code || error?.name || 'error')), {diag: hydropacFailure(now, url, 'connect: ' + (error?.cause?.code || error?.name || 'error'))}); }
      if (response.url && response.url !== url) { const head = await peekBody(response); throw Object.assign(Error('redirect'), {diag: hydropacFailure(now, url, 'redirected response', response, {head})}); }
      if (response.status !== 200) { const head = await peekBody(response); throw Object.assign(Error('HTTP ' + response.status), {diag: hydropacFailure(now, url, 'status', response, {head})}); }
      text = await readCapped(response, HYDROPAC_MAX_BYTES);
      const {asOf} = splitHydropacList(text, {fetchedAt: now}); // maintenance pages and other documents throw here
      if (asOf > now + 3 * 3600000) throw Error('in-force time in the future');
      if (meta?.schemaVersion === 1 && Number.isSafeInteger(meta.asOf) && asOf < meta.asOf) throw Error('older list');
      const digest = sha256(text);
      if (meta?.sha256 === digest) { if (failures.length) writeAttempts(); return {action: 'unchanged', url, lookups}; }
      writeAtomic(path.join(dir, MIRROR_FILES.list), text);
      writeAtomic(path.join(dir, MIRROR_FILES.meta), JSON.stringify({schemaVersion: 1, url, fetchedAt: now, asOf, sha256: digest, bytes: Buffer.byteLength(text)}, null, 1) + '\n');
      if (failures.length) writeAttempts();
      return {action: 'updated', url, asOf, lookups};
    } catch (error) {
      failures.push(`${url === HYDROPAC_PRIMARY_URL ? 'primary' : 'fallback'}: ${String(error?.cause?.code || error?.message || error).slice(0, 80)}`);
      recent.push(error?.diag || hydropacFailure(now, url, 'list: ' + String(error?.message || error), response, {bytes: text === null ? null : Buffer.byteLength(text), head: text === null ? null : diagnosticHead(text)}));
    }
  }
  writeAttempts();
  return {action: 'failed', failures, lookups};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {values} = parseArgs({options: {dir: {type: 'string'}, minutes: {type: 'string', default: '4'}}});
  if (!values.dir) throw Error('--dir is required');
  const result = await runHydropacMirror({dir: values.dir, runMs: Number(values.minutes) * 60000});
  console.log(JSON.stringify({t: new Date().toISOString(), event: 'hydropac-mirror', ...result}));
}
