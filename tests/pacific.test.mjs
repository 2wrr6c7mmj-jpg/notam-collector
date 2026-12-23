import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {D1Shim} from '../runtime/d1.mjs';
import {RELAY_URL} from '../runtime/faa.mjs';
import {batchCodes} from '../site/lib/locations.ts';
import {nmsPayload} from '../site/lib/nms-store.ts';
import {collectPacific, pacificCodes, pacificPayload} from '../pacific.mjs';

const env = () => {
  const DB = new D1Shim(path.join(mkdtempSync(path.join(tmpdir(), 'nc-')), 's.sqlite'));
  DB.migrate(new URL('../site/drizzle/', import.meta.url).pathname);
  return {DB, NMS_RELAY_URL: RELAY_URL, NMS_RELAY_SECRET: 'x'};
};
// Instead of the 2.1 s between two requests: the lease that spaces them is let go.
const pauseOf = e => async () => { await e.DB.prepare('UPDATE nav_refresh SET lease_until = 0, started_at = 0').run(); };
const feature = code => ({type: 'Feature', geometry: null, properties: {coreNOTAMData: {notam: {id: code, number: 'A1/26', location: code, icaoLocation: code,
  text: 'HAZARDOUS OPS', effectiveStart: '2026-12-24T00:00:00.000Z', effectiveEnd: '2026-12-25T00:00:00.000Z'}}}});
const relay = answer => async (_url, init) => Response.json(answer(JSON.parse(init.body).codes[0]));

test('the Pacific locations stay out of NOTAM Watch\'s own list and file', async () => {
  assert.deepEqual(pacificCodes.filter(code => batchCodes.includes(code)), []);
  const e = env();
  await collectPacific(e, relay(code => ({features: [feature(code)], fetchedAt: Date.now()})), {pause: pauseOf(e)});
  const nms = await nmsPayload(e.DB);
  assert.deepEqual(nms.searched, batchCodes);
  assert.equal(nms.items.length, 0);
  const pacific = await pacificPayload(e.DB);
  assert.deepEqual(pacific.searched, pacificCodes);
  assert.deepEqual(pacific.items.map(item => item.location), pacificCodes);
  assert.deepEqual(pacific.statuses.map(status => status.state), pacificCodes.map(() => 'ok'));
});

test('one failing location leaves the others, and nothing is thrown', async () => {
  const e = env();
  const report = await collectPacific(e, relay(code => (code === 'PGZU' ? {error: 'HTTP 404'} : {features: [feature(code)], fetchedAt: Date.now()})), {pause: pauseOf(e)});
  assert.ok(report.PGZU.error);
  const {statuses} = await pacificPayload(e.DB);
  assert.deepEqual(statuses.map(status => [status.code, status.state, status.fetchedAt === null]), [['KZAK', 'ok', false], ['PGZU', 'error', true], ['PGUM', 'ok', false]]);
  const late = await collectPacific(e, async () => { throw new Error('not asked'); }, {pause: pauseOf(e), deadline: 0});
  assert.deepEqual(Object.values(late).map(r => r.error), pacificCodes.map(() => 'deadline'));
});

test('a location that does not answer is left after the limit', async () => {
  const e = env();
  const slow = async (url, init) => (JSON.parse(init.body).codes[0] === 'KZAK' ? new Promise(resolve => setTimeout(() => resolve(Response.json({features: []})), 400)) : Response.json({features: []}));
  const from = Date.now(), report = await collectPacific(e, slow, {pause: pauseOf(e), limit: 100});
  assert.ok(Date.now() - from < 350);
  assert.deepEqual(Object.values(report).map(r => r.error), pacificCodes.map(() => 'deadline'));
  await new Promise(resolve => setTimeout(resolve, 400));
});

test('a saved Pacific record that cannot be written out does not hold back NOTAM Watch\'s files', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nc-')), db = path.join(dir, 's.sqlite'), root = new URL('..', import.meta.url).pathname;
  const DB = new D1Shim(db);
  DB.migrate(path.join(root, 'site/drizzle/'));
  await DB.prepare('INSERT INTO notam_data (code, data) VALUES (?, ?)').bind('KZAK', JSON.stringify({code: 'KZAK', items: [{id: 'X', location: 'KZAK'}], fetchedAt: 1, checkedAt: 1, error: null})).run();
  DB.close();
  const run = spawnSync(process.execPath, ['--no-warnings', '--experimental-transform-types', '--import', './runtime/register.mjs', 'collect.mjs', '--db', db, '--out', dir, '--export-only'], {cwd: root, encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(path.join(dir, 'api/nms.json')) && existsSync(path.join(dir, 'api/nav-warnings.json')));
  assert.ok(JSON.parse(readFileSync(path.join(dir, 'collection-report.json'), 'utf8')).pacificFile.error);
});
