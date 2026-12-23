import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {collectAviation, retryAviation, aviationState, readableRecords, RETRY_AFTER} from '../tools/collect-aviation.mjs';
import {verdict} from '../tools/check-aviation.mjs';
import {batchCodes} from '../site/lib/locations.ts';
import {addedCodes, airportCodes, surroundingCodes} from '../site/lib/added-locations.ts';
import {collectorCodes} from '../history/xnotam.mjs';

const world = (answer) => {
  let clock = 1e12;
  const asked = [], report = {};
  return {asked, report, get now() { return () => clock; }, deadline: 1e12 + 45 * 60000, log: () => {},
    pause: async ms => { clock += ms; },
    refresh: async code => { asked.push(code); clock += 500; const error = answer(code, clock - 1e12); return {items: error ? [] : [1], fetchedAt: error ? null : clock, error}; }};
};
const codes = Array.from({length: 20}, (_, i) => `RJ${String.fromCharCode(65 + i)}A`);

test('a refused token stops after three pairs, and the whole list is asked for again five minutes later', async () => {
  const w = world((_, t) => t < 60000 ? 'FAA 403' : null);
  await collectAviation(codes, w);
  assert.equal(w.asked.length, 6);
  assert.equal(aviationState(codes, w.report).state, 'failed');
  await retryAviation(codes, w);
  assert.deepEqual(w.asked.slice(6), codes);
  assert.deepEqual(aviationState(codes, w.report), {state: 'ok', locations: 20, ok: 20});
});
test('only the missing locations are asked for again, at most twice, and never past the deadline', async () => {
  const w = world(code => code === codes[3] ? 'FAA 500' : null);
  await collectAviation(codes, w); await retryAviation(codes, w);
  assert.deepEqual(w.asked.slice(20), [codes[3], codes[3]]);
  assert.deepEqual(aviationState(codes, w.report), {state: 'partial', locations: 20, ok: 19, missing: [codes[3]], reasons: ['FAA 500']});
  const late = world(() => 'FAA 403'); late.deadline = 1e12 + RETRY_AFTER;
  await collectAviation(codes, late); await retryAviation(codes, late);
  assert.equal(late.asked.length, 6);
});
test('a collection without any NOTAM ends red; a partial one is a warning', () => {
  assert.equal(verdict({state: 'failed', ok: 0, locations: 80, reasons: ['FAA 403']}).code, 1);
  assert.match(verdict({state: 'partial', ok: 40, locations: 80}).line, /^::warning/);
  assert.match(verdict({state: 'partial', ok: 79, locations: 80}).line, /^::notice/);
  assert.deepEqual(verdict({state: 'ok'}), {code: 0, line: null});
  assert.equal(verdict(undefined).code, 0);
});
test('the added locations are new ones, and the replayed past keeps the standard set', () => {
  assert.equal(new Set([...batchCodes, ...addedCodes]).size, batchCodes.length + addedCodes.length);
  assert.ok(addedCodes.every(code => /^[A-Z]{4}$/.test(code)));
  assert.deepEqual(addedCodes, [...surroundingCodes, ...airportCodes]);
  assert.deepEqual(collectorCodes(), batchCodes);
});
test('an added record that cannot be written out keeps its row; a standard one still stops the export', () => {
  const payload = ([r]) => { if (r.bad) throw new Error('broken'); };
  const row = (code, bad) => ({code, bad, items: [1], fetchedAt: 5, checkedAt: 6, error: null});
  const out = readableRecords([row('RJJJ', true), row('KZAK', true), row('VVHM', false)], ['KZAK', 'VVHM'], payload);
  assert.deepEqual(out.map(r => [r.code, r.items.length, r.fetchedAt, !!r.error]), [['RJJJ', 1, 5, false], ['KZAK', 0, 5, true], ['VVHM', 1, 5, false]]);
});
test('a location FAA was not asked for (lease still held) counts as missing and is asked for again', async () => {
  const w = world(() => null), first = w.refresh;
  let held = true;
  w.refresh = async code => { if (code === codes[0] && held) { held = false; return {items: [], fetchedAt: null, error: null, updating: true}; } return first(code); };
  await collectAviation(codes, w);
  assert.equal(aviationState(codes, w.report).ok, 19);
  await retryAviation(codes, w);
  assert.equal(aviationState(codes, w.report).state, 'ok');
});
test('a pause separates the Pacific locations from the next request', async () => {
  const source = await readFile(new URL('../collect.mjs', import.meta.url), 'utf8');
  assert.match(source, /over = true;\n\s+await pause\(2100\);/);
});
