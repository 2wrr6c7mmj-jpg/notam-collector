import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {lastSlot, collectionDue, runClock, handover, kick, github, clockCommand, COLLECT_DUE, RUN_MS} from '../tools/collect-clock.mjs';

const Z = s => Date.parse(s);
const MIN = 60000;

test('slots are UTC even hours :35', () => {
  assert.equal(lastSlot(Z('2026-12-02T08:35:00Z')), Z('2026-12-02T08:35:00Z'));
  assert.equal(lastSlot(Z('2026-12-02T10:34:59Z')), Z('2026-12-02T08:35:00Z'));
  assert.equal(lastSlot(Z('2026-12-02T00:10:00Z')), Z('2026-12-01T22:35:00Z'));
});

test('a slot is started once when not covered, nothing while a collection waits or runs', () => {
  const now = Z('2026-12-02T10:40:00Z');
  assert.equal(collectionDue({now, lastCollectionAt: Z('2026-12-02T08:44:00Z'), active: false}), true);
  assert.equal(collectionDue({now, lastCollectionAt: Z('2026-12-02T10:37:00Z'), active: false}), false, 'already covered');
  assert.equal(collectionDue({now, lastCollectionAt: Z('2026-12-02T10:20:00Z'), active: false}), false, 'a collection by hand just before the slot');
  assert.equal(collectionDue({now, lastCollectionAt: Z('2026-12-02T08:44:00Z'), active: true}), false);
  assert.equal(collectionDue({now, lastCollectionAt: null, active: false}), true, 'no collection yet');
  const started = {slot: lastSlot(now), at: now - 10 * MIN};
  assert.equal(collectionDue({now, lastCollectionAt: Z('2026-12-02T08:44:00Z'), active: false, lastStartFor: started}), false);
  assert.equal(collectionDue({now: now + 25 * MIN, lastCollectionAt: Z('2026-12-02T08:44:00Z'), active: false, lastStartFor: started}), true, 'tried again after 30 minutes');
  assert.ok(COLLECT_DUE === 100 * MIN);
});

function fakeGitHub(start, {collectionMinutes = 8, lastCollectionAt = start - 3 * 60 * MIN} = {}) {
  const calls = [], runs = [];
  let now = start;
  const gh = {
    lastCollectionAt: async () => { for (const r of runs) if (r.workflow === 'collect.yml' && now >= r.at + collectionMinutes * MIN) lastCollectionAt = Math.max(lastCollectionAt, r.at + collectionMinutes * MIN); return lastCollectionAt; },
    active: async workflow => runs.some(r => r.workflow === workflow && now < r.at + (workflow === 'collect.yml' ? collectionMinutes : 3) * MIN),
    dispatch: async (workflow, inputs) => { calls.push({workflow, inputs, at: now}); runs.push({workflow, at: now}); },
  };
  return {gh, calls, clock: () => now, sleep: async ms => { now += ms; }};
}

test('one run of the clock starts every slot once and the copy job every 20 minutes', async () => {
  const start = Z('2026-12-02T09:00:00Z');
  const f = fakeGitHub(start);
  const counts = await runClock({gh: f.gh, clock: f.clock, sleep: f.sleep, log: () => {}});
  const collections = f.calls.filter(c => c.workflow === 'collect.yml');
  // Overdue at the start (08:35 not covered). The next start waits for the
  // collection's 100-minute window (10:50, 12:40); the run ends at 14:30 and
  // the next run takes 14:35, back on the slot.
  assert.deepEqual(collections.map(c => new Date(c.at).toISOString().slice(11, 16)), ['09:00', '10:50', '12:40']);
  assert.ok(collections.every(c => c.inputs.if_due === 'true'));
  const mirrors = f.calls.filter(c => c.workflow === 'hydropac-mirror.yml');
  assert.equal(mirrors.length, Math.ceil(RUN_MS / (20 * MIN)));
  assert.equal(counts.collections, 3);
  // HYDROPAC stopped: no copy job.
  const g = fakeGitHub(start);
  await runClock({gh: g.gh, clock: g.clock, sleep: g.sleep, mirror: false, log: () => {}});
  assert.equal(g.calls.filter(c => c.workflow === 'hydropac-mirror.yml').length, 0);
});

test('a collection started by the schedule or by hand is not started again', async () => {
  const start = Z('2026-12-02T10:30:00Z');
  const f = fakeGitHub(start, {lastCollectionAt: Z('2026-12-02T08:44:00Z')});
  // A scheduled collection runs from 10:31 to 10:39.
  const busy = f.gh.active;
  f.gh.active = async workflow => workflow === 'collect.yml' && f.clock() >= Z('2026-12-02T10:31:00Z') && f.clock() < Z('2026-12-02T10:39:00Z') ? true : busy(workflow);
  const last = f.gh.lastCollectionAt;
  f.gh.lastCollectionAt = async () => f.clock() >= Z('2026-12-02T10:39:00Z') ? Z('2026-12-02T10:39:00Z') : last();
  await runClock({gh: f.gh, clock: f.clock, sleep: f.sleep, runMs: 60 * MIN, log: () => {}});
  assert.deepEqual(f.calls.filter(c => c.workflow === 'collect.yml'), [], 'the 10:35 slot was covered by the other run');
});

test('a refused token stops the clock; other errors are counted', async () => {
  const start = Z('2026-12-02T10:30:00Z');
  const f = fakeGitHub(start);
  f.gh.lastCollectionAt = async () => { throw Object.assign(new Error('GitHub refused (HTTP 403)'), {refused: true}); };
  await assert.rejects(runClock({gh: f.gh, clock: f.clock, sleep: f.sleep, log: () => {}}), /refused/);
  const g = fakeGitHub(start);
  g.gh.lastCollectionAt = async () => { throw new Error('GitHub HTTP 502'); };
  const counts = await runClock({gh: g.gh, clock: g.clock, sleep: g.sleep, runMs: 60 * MIN, log: () => {}});
  assert.ok(counts.failures >= 10);
});

test('a rate limit near the end does not keep the clock past its run time', async () => {
  const start = Z('2026-12-02T09:00:00Z');
  const f = fakeGitHub(start);
  const lastCollectionAt = f.gh.lastCollectionAt;
  f.gh.lastCollectionAt = async () => {
    if (f.clock() - start >= 325 * MIN) throw Object.assign(new Error('GitHub rate limit (HTTP 429)'), {retryAfterMs: 60 * MIN});
    return lastCollectionAt();
  };
  const counts = await runClock({gh: f.gh, clock: f.clock, sleep: f.sleep, log: () => {}});
  assert.ok(counts.failures >= 1);
  assert.ok(f.clock() - start <= RUN_MS + 1000, `ended at ${(f.clock() - start) / MIN} min`);
});

test('handover starts one next run unless one is already waiting', async () => {
  const calls = [];
  const gh = {active: async (w, except) => { calls.push(['active', w, except]); return false; }, dispatch: async w => calls.push(['dispatch', w])};
  assert.equal(await handover({gh, self: '42', log: () => {}}), true);
  assert.deepEqual(calls, [['active', 'collect-clock.yml', '42'], ['dispatch', 'collect-clock.yml']]);
  const waiting = {active: async () => true, dispatch: async () => { throw Error('must not start'); }};
  assert.equal(await handover({gh: waiting, self: '42', log: () => {}}), false);
});

test('the GitHub calls: branch time, runs by status (own run left out), dispatch on main', async () => {
  const seen = [];
  const fetcher = async (url, init) => {
    seen.push([init.method, url.replace('https://api.github.com/repos/o/r', ''), init.headers.Authorization, init.body]);
    if (url.endsWith('/branches/data')) return new Response(JSON.stringify({commit: {commit: {committer: {date: '2026-12-02T08:44:16Z'}}}}), {status: 200});
    if (url.includes('/runs?status=in_progress')) return new Response(JSON.stringify({workflow_runs: [{id: 42}]}), {status: 200});
    if (url.includes('/runs?')) return new Response(JSON.stringify({workflow_runs: []}), {status: 200});
    return new Response(null, {status: 204});
  };
  const gh = github({token: 't', repo: 'o/r', fetcher});
  assert.equal(await gh.lastCollectionAt(), Z('2026-12-02T08:44:16Z'));
  assert.equal(await gh.active('collect-clock.yml', 42), false, 'its own run does not count');
  assert.equal(await gh.active('collect-clock.yml'), true);
  await gh.dispatch('collect.yml', {if_due: 'true'});
  const last = seen.at(-1);
  assert.deepEqual([last[0], last[1], last[2]], ['POST', '/actions/workflows/collect.yml/dispatches', 'Bearer t']);
  assert.deepEqual(JSON.parse(last[3]), {ref: 'main', inputs: {if_due: 'true'}});
  const refused = github({token: 't', repo: 'o/r', fetcher: async () => new Response('', {status: 403})});
  await assert.rejects(refused.lastCollectionAt(), e => e.refused === true);
});

test('a rate-limit 403 or 429 is passed over; only a refused token stops the clock', async () => {
  const answer = (status, headers = {}) => github({token: 't', repo: 'o/r', fetcher: async () => new Response('', {status, headers})});
  for (const [status, headers] of [[403, {'retry-after': '60'}], [403, {'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 120)}], [429, {}]]) {
    const e = await answer(status, headers).lastCollectionAt().catch(x => x);
    assert.equal(e.refused, undefined, `${status} ${JSON.stringify(headers)}`);
    assert.ok(e.retryAfterMs > 0);
  }
  assert.equal((await answer(403).lastCollectionAt().catch(x => x)).refused, true);
  assert.equal((await answer(401).lastCollectionAt().catch(x => x)).refused, true);

  // The clock waits out the limit and goes on.
  const start = Z('2026-12-02T10:30:00Z');
  const f = fakeGitHub(start, {lastCollectionAt: Z('2026-12-02T08:44:00Z')});
  const real = f.gh.lastCollectionAt, asked = [];
  let limited = true;
  f.gh.lastCollectionAt = async () => { asked.push(f.clock()); if (limited) { limited = false; throw Object.assign(new Error('GitHub rate limit (HTTP 403)'), {retryAfterMs: 15 * MIN}); } return real(); };
  const counts = await runClock({gh: f.gh, clock: f.clock, sleep: f.sleep, runMs: 60 * MIN, log: () => {}});
  assert.equal(counts.failures, 1);
  assert.ok(asked[1] - asked[0] >= 15 * MIN, 'the next call waits for Retry-After');
  assert.equal(f.calls.filter(c => c.workflow === 'collect.yml').length, 1, 'the slot is still started');
});

test('a collection starts the clock only when none is running or waiting', async () => {
  const calls = [];
  assert.equal(await kick({gh: {active: async w => { calls.push(w); return true; }, dispatch: async () => { throw Error('must not start'); }}, log: () => {}}), false);
  assert.equal(await kick({gh: {active: async () => false, dispatch: async w => calls.push('dispatch ' + w)}, log: () => {}}), true);
  assert.deepEqual(calls, ['collect-clock.yml', 'dispatch collect-clock.yml']);
});

test('workflows: the handover runs after a clock that ran its time (even failed), not after a cancelled, skipped or early-failed one; the kick is a job of its own', () => {
  const clock = readFileSync(new URL('../.github/workflows/collect-clock.yml', import.meta.url), 'utf8');
  assert.ok(clock.includes("- name: Run the clock\n        id: clock\n"));
  assert.ok(clock.includes("- name: Hand over to the next run\n        if: ${{ !cancelled() && (steps.clock.outcome == 'success' || env.CLOCK_RAN == '1') && env.CLOCK_REFUSED != '1' && vars.COLLECT_RELAY != 'off' }}"));
  const collect = readFileSync(new URL('../.github/workflows/collect.yml', import.meta.url), 'utf8');
  const [top, job] = collect.split(/\n  clock:\n/);
  assert.ok(job, 'collect.yml has a clock job');
  assert.doesNotMatch(top.slice(0, top.indexOf('\njobs:')), /actions:/, 'the collection keeps contents: write only');
  assert.match(job, /needs: collect/);
  assert.match(job, /if: \$\{\{ !cancelled\(\) && github\.ref == 'refs\/heads\/main' && vars\.COLLECT_RELAY != 'off' \}\}/);
  assert.match(job, /permissions:\n\s+contents: read\n\s+actions: write/);
  assert.match(job, /\n    continue-on-error: true\n/, 'the whole job');
  assert.match(job, /\n        continue-on-error: true\n/, 'and the step');
  assert.match(job, /node tools\/collect-clock\.mjs kick/);
});

test('a clock that ran its time marks CLOCK_RAN (rate limits still hand over); a refused token or an early error does not', async () => {
  const envFile = path.join(mkdtempSync(path.join(tmpdir(), 'cc-')), 'env');
  writeFileSync(envFile, '');
  const refused = async () => { throw Object.assign(new Error('GitHub refused (HTTP 403)'), {refused: true}); };
  assert.equal(await clockCommand({gh: {}, env: {GITHUB_ENV: envFile}, log: () => {}, run: refused}), 1);
  assert.equal(readFileSync(envFile, 'utf8'), 'CLOCK_REFUSED=1\n', 'not CLOCK_RAN');
  const envFile2 = path.join(mkdtempSync(path.join(tmpdir(), 'cc-')), 'env');
  writeFileSync(envFile2, '');
  const limited = async () => ({collections: 0, mirrors: 0, failures: 25});
  assert.equal(await clockCommand({gh: {}, env: {GITHUB_ENV: envFile2}, log: () => {}, run: limited}), 1, 'failed');
  assert.equal(readFileSync(envFile2, 'utf8'), 'CLOCK_RAN=1\n', 'but it ran its time: the handover runs');
  assert.equal(await clockCommand({gh: {}, env: {GITHUB_ENV: envFile2}, log: () => {}, run: async () => ({collections: 1, mirrors: 1, failures: 0})}), 0);
  const envFile3 = path.join(mkdtempSync(path.join(tmpdir(), 'cc-')), 'env');
  writeFileSync(envFile3, '');
  await assert.rejects(clockCommand({gh: {}, env: {GITHUB_ENV: envFile3}, log: () => {}, run: async () => { throw new Error('bug'); }}), /bug/);
  assert.equal(readFileSync(envFile3, 'utf8'), '', 'an early failure is not marked: no handover');
});
