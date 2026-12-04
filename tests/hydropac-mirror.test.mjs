import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {D1Shim} from '../runtime/d1.mjs';
import {
  runHydropacMirror, readHydropacMirror, cycleStart, MAX_ATTEMPTS_PER_CYCLE, MIRROR_FILES,
} from '../tools/hydropac-mirror.mjs';
import {HYDROPAC_PRIMARY_URL, HYDROPAC_FALLBACK_URL, hydropacSource, useHydropacMirror, HYDROPAC_MIRROR_MAX_AGE_MS} from '../site/lib/nga-hydropac.ts';
import {refreshNavSource, navPayload, finishPendingHydropac} from '../site/lib/nav-store.ts';

const LIST = readFileSync(new URL('./fixtures/nga/DailyMemPAC.txt', import.meta.url), 'utf8');
const AS_OF = Date.parse('2026-12-01T14:20:00Z');
const T = Date.parse('2026-12-01T16:00:00Z');
const dir = () => mkdtempSync(path.join(tmpdir(), 'hm-'));
const text = (body, status = 200, type = 'text/plain') => new Response(body, {status, headers: {'content-type': type}});
const migrations = new URL('../site/drizzle/', import.meta.url).pathname;
const freshDb = () => { const db = new D1Shim(path.join(dir(), 's.sqlite')); db.migrate(migrations); return db; };
const dnsError = () => Object.assign(new Error('queryA ESERVFAIL msi.nga.mil'), {code: 'ESERVFAIL'});
function harness({resolveAfter = 0, answers = []} = {}) {
  let now = T, lookups = 0;
  const requests = [];
  return {
    requests, get lookups() { return lookups; },
    opts: d => ({
      dir: d, env: {}, clock: () => now, sleep: async ms => { now += ms; },
      lookup: async () => { lookups++; now += 1000; if (lookups <= resolveAfter) throw dnsError(); },
      fetcher: async (url, init) => { requests.push(url); assert.equal(init.redirect, 'manual'); assert.deepEqual(Object.keys(init.headers), ['Accept']); const a = answers.shift(); if (a instanceof Error) throw a; return a(); },
    }),
    advance: ms => { now += ms; },
  };
}

test('the day of the list starts at 14:35Z', () => {
  assert.equal(cycleStart(Date.parse('2026-12-01T16:00:00Z')), Date.parse('2026-12-01T14:35:00Z'));
  assert.equal(cycleStart(Date.parse('2026-12-02T09:00:00Z')), Date.parse('2026-12-01T14:35:00Z'));
  assert.equal(cycleStart(Date.parse('2026-12-02T14:35:00Z')), Date.parse('2026-12-02T14:35:00Z'));
});

test('no request while name resolution fails; one read once it resolves', async () => {
  const d = dir();
  const down = harness({resolveAfter: 1000});
  assert.equal((await runHydropacMirror({...down.opts(d), runMs: 4 * 60000, intervalMs: 30000})).action, 'unresolved');
  assert.ok(down.lookups >= 7 && down.lookups <= 9, 'tries at intervals for the run');
  assert.deepEqual(down.requests, []);
  assert.ok(!existsSync(path.join(d, MIRROR_FILES.attempts)), 'nothing is written without a request');

  const up = harness({resolveAfter: 2, answers: [() => text('<html>down</html>', 503, 'text/html'), () => text(LIST)]});
  const r = await runHydropacMirror(up.opts(d));
  assert.equal(r.action, 'updated');
  assert.deepEqual(up.requests, [HYDROPAC_PRIMARY_URL, HYDROPAC_FALLBACK_URL]);
  assert.equal(readFileSync(path.join(d, MIRROR_FILES.list), 'utf8'), LIST, 'kept verbatim');
  const meta = JSON.parse(readFileSync(path.join(d, MIRROR_FILES.meta), 'utf8'));
  assert.equal(meta.url, HYDROPAC_FALLBACK_URL);
  assert.equal(meta.asOf, AS_OF);
  assert.ok(meta.fetchedAt > T);
  const attempts = JSON.parse(readFileSync(path.join(d, MIRROR_FILES.attempts), 'utf8'));
  assert.deepEqual({...attempts, recent: undefined}, {schemaVersion: 1, cycle: cycleStart(T), count: 1, recent: undefined});
  // What the failed request answered is kept for the operators.
  assert.equal(attempts.recent.length, 1);
  assert.deepEqual({...attempts.recent[0], at: 0}, {at: 0, url: 'primary', status: 503, contentType: 'text/html', bytes: null, location: null, head: '<html>down</html>', check: 'status'});
  // Later the same day: nothing more, not even a lookup.
  const again = harness();
  assert.equal((await runHydropacMirror(again.opts(d))).action, 'current');
  assert.equal(again.lookups, 0);
  assert.deepEqual(again.requests, []);
  assert.ok(readHydropacMirror(d));
});

test('the next day: an unchanged list writes nothing; attempts per day are capped', async () => {
  const d = dir();
  await runHydropacMirror(harness({answers: [() => text(LIST)]}).opts(d));
  const before = readFileSync(path.join(d, MIRROR_FILES.meta), 'utf8');
  const next = harness({answers: [() => text(LIST)]});
  next.advance(24 * 3600000);
  assert.equal((await runHydropacMirror(next.opts(d))).action, 'unchanged');
  assert.equal(readFileSync(path.join(d, MIRROR_FILES.meta), 'utf8'), before);

  const failing = dir();
  let requests = 0;
  for (let i = 0; i < MAX_ATTEMPTS_PER_CYCLE + 2; i++) {
    const h = harness({answers: [() => text('', 503), () => text('<!DOCTYPE html><html><body>maintenance</body></html>')]});
    const r = await runHydropacMirror(h.opts(failing));
    requests += h.requests.length;
    assert.equal(r.action, i < MAX_ATTEMPTS_PER_CYCLE ? 'failed' : 'limit');
  }
  assert.equal(requests, 2 * MAX_ATTEMPTS_PER_CYCLE);
  assert.ok(!existsSync(path.join(failing, MIRROR_FILES.list)));
});

test('only a list newer than or as new as the kept one is kept; stopping stops the job', async () => {
  const d = dir();
  await runHydropacMirror(harness({answers: [() => text(LIST)]}).opts(d));
  const older = harness({answers: [() => text(LIST.replace('011420Z DEC 26', '301420Z NOV 26')), () => text(LIST.replace('011420Z DEC 26', '301420Z NOV 26'))]});
  older.advance(24 * 3600000);
  assert.equal((await runHydropacMirror(older.opts(d))).action, 'failed');
  assert.equal(JSON.parse(readFileSync(path.join(d, MIRROR_FILES.meta), 'utf8')).asOf, AS_OF);
  const stopped = harness();
  assert.equal((await runHydropacMirror({...stopped.opts(dir()), env: {NGA_HYDROPAC: 'off'}})).action, 'stopped');
  assert.equal(stopped.lookups, 0);
});

test('a copy is used only when consistent, recent and not older than what is published', async () => {
  const d = dir();
  await runHydropacMirror(harness({answers: [() => text(LIST)]}).opts(d));
  const mirror = readHydropacMirror(d);
  const empty = {items: [], status: {...hydropacSource, state: 'error', checkedAt: T, fetchedAt: null, count: 0, pages: 0, detail: ''}};
  const used = await useHydropacMirror(hydropacSource, empty, mirror, T + 3600000);
  assert.equal(used.status.state, 'ok');
  assert.equal(used.items.length, 27);
  assert.equal(used.hydropac.via, 'mirror');
  assert.equal(used.status.fetchedAt, mirror.meta.fetchedAt, 'the time the list was read, not now');
  assert.doesNotMatch(used.status.detail, /写し|ミラー|mirror|branch|枝|ワークフロー/i);
  assert.equal(await useHydropacMirror(hydropacSource, empty, mirror, mirror.meta.fetchedAt + HYDROPAC_MIRROR_MAX_AGE_MS + 1), null, 'older than 48 hours');
  assert.equal(await useHydropacMirror(hydropacSource, {...empty, status: {...empty.status, fetchedAt: mirror.meta.fetchedAt + 1}}, mirror, T + 3600000), null, 'source clocks never go back');
  writeFileSync(path.join(d, MIRROR_FILES.list), LIST + 'x');
  assert.equal(readHydropacMirror(d), null, 'a list that does not match its record is not read');
  assert.equal(await useHydropacMirror(hydropacSource, empty, {...mirror, meta: {...mirror.meta, url: 'https://example.com/DailyMemPAC.txt'}}, T + 3600000), null);
});

test('the collector reads the copy only after both direct requests failed', async () => {
  const d = dir();
  await runHydropacMirror(harness({answers: [() => text(LIST)]}).opts(d));
  // The copy was read a little before this collection.
  const meta = JSON.parse(readFileSync(path.join(d, MIRROR_FILES.meta), 'utf8'));
  meta.fetchedAt = Date.now() - 3600000;
  writeFileSync(path.join(d, MIRROR_FILES.meta), JSON.stringify(meta));
  const db = freshDb();
  const down = async () => { throw Object.assign(new TypeError('fetch failed'), {cause: {code: 'EAI_AGAIN'}}); };
  const first = await refreshNavSource(db, 'nga-hydropac', down, true);
  assert.equal(first.status.state, 'error');
  let clock = Date.now() + 60000;
  const done = await finishPendingHydropac(db, down, {deadline: clock + 40 * 60000, clock: () => clock, pause: async ms => { clock += ms; }, mirror: readHydropacMirror(d)});
  assert.equal(done.status.state, 'ok');
  assert.equal(done.hydropac.via, 'mirror');
  const payload = await navPayload(db);
  const row = payload.sources.find(s => s.id === 'nga-hydropac');
  assert.equal(row.count, 27);
  assert.doesNotMatch(JSON.stringify(row), /mirror|写し|via/i, 'the public row does not mention the copy');
  assert.equal(payload.items.filter(n => n.sourceId === 'nga-hydropac').length, 27);

  // A direct read that works leaves the copy unused.
  const db2 = freshDb();
  const ok = await refreshNavSource(db2, 'nga-hydropac', async () => text(LIST), true);
  assert.equal(ok.hydropac.via, undefined);
  assert.equal(await finishPendingHydropac(db2, down, {deadline: Date.now() + 40 * 60000, mirror: readHydropacMirror(d)}), null);
});

test('failed requests are recorded with what they answered, a few at most', async () => {
  const d = dir();
  const page = '<!DOCTYPE html>\n<html>\n<head><title>MSI Site Maintenance</title></head>\n<body>' + 'x'.repeat(500) + '</body></html>';
  for (let i = 0; i < 4; i++) {
    const h = harness({answers: [() => new Response(null, {status: 302, headers: {location: 'https://msi.nga.mil/maintenance'}}), () => text(page, 200, 'text/html; charset=utf-8')]});
    h.advance(i * 24 * 3600000);
    assert.equal((await runHydropacMirror(h.opts(d))).action, 'failed');
  }
  const {recent} = JSON.parse(readFileSync(path.join(d, MIRROR_FILES.attempts), 'utf8'));
  assert.equal(recent.length, 6, 'the last six');
  const [redirect, maintenance] = recent.slice(-2);
  assert.equal(redirect.url, 'primary');
  assert.equal(redirect.status, 302);
  assert.equal(redirect.location, 'https://msi.nga.mil/maintenance');
  assert.equal(maintenance.url, 'fallback');
  assert.equal(maintenance.contentType, 'text/html; charset=utf-8');
  assert.equal(maintenance.bytes, Buffer.byteLength(page));
  assert.match(maintenance.head, /^<!DOCTYPE html> <html> <head><title>MSI Site Maintenance<\/title>/);
  assert.ok(!/\n/.test(maintenance.head) && maintenance.head.length <= 200);
  assert.match(maintenance.check, /^list: HYDROPAC list is an HTML page/);
});

test('the mirror keeps a list written without years', async () => {
  const d = dir();
  const noYear = LIST.replace('HYDROPAC IN FORCE AS OF 011420Z DEC 26.\n\nTo receive', 'HYDROPAC IN FORCE AS OF 011420Z DEC. To receive').replace(/^(\d{6}Z [A-Z]{3}) \d{2}$/gm, '$1');
  const r = await runHydropacMirror(harness({answers: [() => text('<html>down</html>', 503, 'text/html'), () => text(noYear)]}).opts(d));
  assert.equal(r.action, 'updated');
  assert.equal(r.asOf, AS_OF);
  assert.equal(readFileSync(path.join(d, MIRROR_FILES.list), 'utf8'), noYear, 'kept verbatim');
  // And the collector reads the copy with the copy's fetch time.
  const mirror = readHydropacMirror(d);
  const empty = {items: [], status: {...hydropacSource, state: 'error', checkedAt: T, fetchedAt: null, count: 0, pages: 0, detail: ''}};
  const used = await useHydropacMirror(hydropacSource, empty, mirror, T + 3600000);
  assert.equal(used.items.length, 27);
  assert.equal(used.hydropac.asOf, AS_OF);
});
