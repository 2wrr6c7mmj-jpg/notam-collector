// NOTAMs of the Pacific locations the FAA runs: Oakland Oceanic (KZAK) and Guam (PGZU control, PGUM airport).
// They carry the falling areas of launches and re-entries over the Pacific.
//
// They are kept out of nms.json: NOTAM Watch's publication stops when the number of aviation locations changes
// (notam-auto-update bridge.mjs, "source coverage changed"), and its map does not cover the Pacific. They go to a file
// of their own, nms-pacific.json, in the same shape; a location that fails keeps its last record with its old fetchedAt.
import {codePayload, readCodeRecords, refreshCode} from './site/lib/nms-store.ts';

export const pacificCodes = ['KZAK', 'PGZU', 'PGUM'];

/** Reads each location, one after the other. Never throws: the collection does not depend on it. */
export async function collectPacific(env, fetcher, {pause, deadline = Infinity, log = () => {}}) {
  const report = {};
  for (const code of pacificCodes) {
    if (Date.now() >= deadline) { report[code] = {error: 'deadline'}; continue; }
    await pause(2100);
    try {
      const result = await refreshCode(env, code, fetcher, true);
      report[code] = {count: result.items.length, fetchedAt: result.fetchedAt, error: result.error};
    } catch (error) { report[code] = {error: String(error?.message || error).slice(0, 200)}; }
    log('pacific', {code, ...report[code]});
  }
  return report;
}

export const pacificPayload = async db => codePayload(await readCodeRecords(db, pacificCodes));
