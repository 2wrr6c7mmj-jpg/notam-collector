// NOTAMs of the Pacific locations the FAA runs: Oakland Oceanic (KZAK) and Guam (PGZU control, PGUM airport).
// They carry the falling areas of launches and re-entries over the Pacific.
//
// They are kept out of nms.json: NOTAM Watch's publication stops when the number of aviation locations changes
// (notam-auto-update bridge.mjs, "source coverage changed"), and its map does not cover the Pacific. They go to a file
// of their own, nms-pacific.json, in the same shape; a location that fails keeps its last record with its old fetchedAt.
import {codePayload, readCodeRecords, refreshCode} from './site/lib/nms-store.ts';

export const pacificCodes = ['KZAK', 'PGZU', 'PGUM'];

// All three together: a location answers page by page, each with its own time limit, and must not eat the job's time.
export const PACIFIC_LIMIT = 3 * 60000;

/** Reads each location, one after the other, for at most `limit` ms. Never throws: the collection does not depend on it. */
export async function collectPacific(env, fetcher, {pause, deadline = Infinity, limit = PACIFIC_LIMIT, log = () => {}}) {
  const report = {}, end = Math.min(deadline, Date.now() + limit);
  let timer;
  const over = new Promise(resolve => { if (Number.isFinite(end)) timer = setTimeout(() => resolve(null), Math.max(0, end - Date.now())); });
  for (const code of pacificCodes) {
    if (Date.now() >= end) { report[code] = {error: 'deadline'}; continue; }
    await pause(2100);
    try {
      const result = await Promise.race([refreshCode(env, code, fetcher, true), over]);
      if (!result) { report[code] = {error: 'deadline'}; continue; }
      report[code] = {count: result.items.length, fetchedAt: result.fetchedAt, error: result.error};
    } catch (error) { report[code] = {error: String(error?.message || error).slice(0, 200)}; }
    log('pacific', {code, ...report[code]});
  }
  clearTimeout(timer);
  return report;
}

export const pacificPayload = async db => codePayload(await readCodeRecords(db, pacificCodes));
