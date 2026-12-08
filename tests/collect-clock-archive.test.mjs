// The clock starts the recorder of published snapshots (archive.yml) after
// each publication of NOTAM Watch. A stand-in for GitHub and the site: a
// started recorder run records the publication that is live when it runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {lastPublication, archiveStep, runClock, github, clockCommand, ARCHIVE_AFTER, ARCHIVE_RETRY, ARCHIVE_FAILURES} from '../tools/collect-clock.mjs';

const Z = s => Date.parse(s);
const MIN = 60000, HOUR = 60 * MIN;
const hhmm = t => new Date(t).toISOString().slice(11, 16);
/** An answer of GitHub as github() throws it. */
const http = status => Object.assign(new Error(`GitHub HTTP ${status}`), {status});

test('publications are UTC odd hours :13; the recorder is due 12 minutes later', () => {
  assert.equal(lastPublication(Z('2026-12-02T09:13:00Z')), Z('2026-12-02T09:13:00Z'));
  assert.equal(lastPublication(Z('2026-12-02T11:12:59Z')), Z('2026-12-02T09:13:00Z'));
  assert.equal(lastPublication(Z('2026-12-02T00:10:00Z')), Z('2026-12-01T23:13:00Z'));
  assert.equal(ARCHIVE_AFTER, 12 * MIN);
  assert.equal(ARCHIVE_RETRY, 45 * MIN);
});

test('the recorder is started when the newest point is older than the publication, and again after 45 minutes', () => {
  const p = Z('2026-12-02T09:13:00Z'), before = Z('2026-12-02T07:14:30Z'), nextDue = Z('2026-12-02T11:25:00Z');
  // Until 12 minutes after a publication began, the one before it counts.
  assert.deepEqual(archiveStep({now: Z('2026-12-02T09:24:59Z'), lastRecordedAt: before}), {publication: Z('2026-12-02T07:13:00Z'), start: false, next: Z('2026-12-02T09:25:00Z')});
  let now = Z('2026-12-02T09:25:00Z');
  assert.deepEqual(archiveStep({now, lastRecordedAt: before}), {publication: p, start: true, next: now + 45 * MIN});
  assert.deepEqual(archiveStep({now, lastRecordedAt: null}), {publication: p, start: true, next: now + 45 * MIN}, 'no archive branch yet');
  assert.deepEqual(archiveStep({now, lastRecordedAt: NaN}), {publication: p, start: true, next: now + 45 * MIN}, 'a newest point without a time');
  assert.deepEqual(archiveStep({now, lastRecordedAt: Z('2026-12-02T09:14:30Z')}), {publication: p, start: false, next: nextDue}, 'recorded: nothing until the next publication');
  // Started at 09:27 and still not recorded: nothing until 10:12, then again, and a third time.
  const started = {publication: p, at: Z('2026-12-02T09:27:00Z')};
  assert.deepEqual(archiveStep({now: Z('2026-12-02T09:32:00Z'), lastRecordedAt: before, lastStartFor: started}), {publication: p, start: false, next: Z('2026-12-02T10:12:00Z')});
  now = Z('2026-12-02T10:12:00Z');
  assert.deepEqual(archiveStep({now, lastRecordedAt: before, lastStartFor: started}), {publication: p, start: true, next: Z('2026-12-02T10:57:00Z')});
  now = Z('2026-12-02T10:57:00Z');
  assert.deepEqual(archiveStep({now, lastRecordedAt: before, lastStartFor: {publication: p, at: Z('2026-12-02T10:12:00Z')}}), {publication: p, start: true, next: nextDue}, 'after the third start, the next look is the next publication');
  // The next publication is started for at once, whenever the last start was.
  now = Z('2026-12-02T11:25:00Z');
  assert.equal(archiveStep({now, lastRecordedAt: before, lastStartFor: {publication: p, at: Z('2026-12-02T10:57:00Z')}}).start, true);
});

/**
 * GitHub and the site. NOTAM Watch publishes at UTC odd hours :13;
 * `liveAfter(p)` is how long after that the publication is live (null: that
 * publication never comes). It is built 90 seconds before it is live. A
 * recorder run takes a minute and records what is live at its end. The
 * archive holds everything published when the clock starts.
 */
function world(start, {liveAfter = () => 3 * MIN, collectionMinutes = 8} = {}) {
  let now = start, lastCollectionAt = start - 3 * HOUR, recorded = null;
  const calls = [], runs = [], asked = [], points = new Set();
  const builtAt = p => p + liveAfter(p) - 90000;
  const live = t => {
    for (let p = lastPublication(t); p > t - 12 * HOUR; p -= 2 * HOUR) if (liveAfter(p) !== null && p + liveAfter(p) <= t) return p;
    return null;
  };
  const record = t => { const p = live(t); if (p !== null) { points.add(builtAt(p)); recorded = Math.max(recorded ?? 0, builtAt(p)); } };
  record(start);
  const settle = () => {
    for (const r of runs) if (r.workflow === 'archive.yml' && !r.done && now >= r.at + MIN) { r.done = true; record(r.at + MIN); }
  };
  const gh = {
    lastCollectionAt: async () => { for (const r of runs) if (r.workflow === 'collect.yml' && now >= r.at + collectionMinutes * MIN) lastCollectionAt = Math.max(lastCollectionAt, r.at + collectionMinutes * MIN); return lastCollectionAt; },
    active: async workflow => runs.some(r => r.workflow === workflow && now < r.at + (workflow === 'collect.yml' ? collectionMinutes : 3) * MIN),
    dispatch: async (workflow, inputs) => { calls.push({workflow, inputs, at: now}); runs.push({workflow, at: now}); },
    lastRecordedAt: async () => { settle(); asked.push(now); return recorded; },
  };
  const run = options => runClock({gh, clock: () => now, sleep: async ms => { now += ms; }, archive: true, log: () => {}, ...options});
  return {
    gh, calls, runs, asked, run, now: () => now, recorded: () => recorded, forget: () => { recorded = null; },
    started: () => calls.filter(c => c.workflow === 'archive.yml').map(c => hhmm(c.at)),
    /** Build times of all recorded points. */
    points: () => { settle(); return [...points].sort().map(hhmm); },
  };
}

test('one run of the clock starts the recorder once for every publication', async () => {
  const f = world(Z('2026-12-02T09:00:00Z'));
  const counts = await f.run();
  // 09:13, 11:13 and 13:13 are published while the clock runs (09:00 to 14:30).
  assert.deepEqual(f.started(), ['09:25', '11:25', '13:25']);
  assert.ok(f.calls.filter(c => c.workflow === 'archive.yml').every(c => c.inputs.clock === 'true'));
  assert.equal(counts.archives, 3);
  assert.deepEqual([counts.failures, counts.archiveFailures], [0, 0]);
  assert.equal(f.recorded(), Z('2026-12-02T13:14:30Z'));
  // The archive's newest point is read at the clock's start, before each start, and once after it.
  assert.deepEqual(f.asked.map(hhmm), ['09:00', '09:25', '10:10', '11:25', '12:10', '13:25', '14:10']);
});

test('the recorder is off unless asked for, and the collection and the copy job are started as without it', async () => {
  // A clock whose rounds (every 5 minutes from its start) do not fall on :25.
  const start = Z('2026-12-02T09:02:30Z');
  const off = world(start), on = world(start);
  await off.run({archive: false});
  await on.run();
  assert.deepEqual(off.started(), []);
  assert.deepEqual(off.asked, []);
  const others = f => f.calls.filter(c => c.workflow !== 'archive.yml');
  assert.deepEqual(others(on), others(off));
  assert.equal(others(on).filter(c => c.workflow === 'collect.yml').length, 3);
  assert.equal(off.now(), on.now());
  // The recorder is started on the first round after :25; it does not wake the clock.
  assert.deepEqual(on.calls.filter(c => c.workflow === 'archive.yml').map(c => new Date(c.at).toISOString().slice(11, 19)), ['09:27:30', '11:27:30', '13:27:30']);
  // Also when the calls for the recorder fail every time.
  const broken = world(start);
  broken.gh.lastRecordedAt = async () => { throw new Error('GitHub HTTP 502'); };
  await broken.run();
  assert.deepEqual(others(broken), others(off));
  assert.deepEqual(broken.started(), []);
  assert.equal(off.now(), broken.now());
});

test('a late publication is recorded by the second start, 45 minutes after the first', async () => {
  // 2026-12-07: the 21:13 publication began at 21:43 and was live at 21:46.
  const f = world(Z('2026-12-07T19:00:00Z'), {liveAfter: p => p === Z('2026-12-07T21:13:00Z') ? 33 * MIN : 3 * MIN});
  await f.run();
  assert.deepEqual(f.started(), ['19:25', '21:25', '22:10', '23:25']);
  assert.equal(f.recorded(), Z('2026-12-07T23:14:30Z'));
  assert.deepEqual(f.asked.map(hhmm), ['19:00', '19:25', '20:10', '21:25', '22:10', '22:55', '23:25', '00:10']);
});

test('a publication that never comes gets three starts, and the next one is started for on time', async () => {
  const f = world(Z('2026-12-02T09:00:00Z'), {liveAfter: p => p === Z('2026-12-02T11:13:00Z') ? null : 3 * MIN});
  await f.run();
  assert.deepEqual(f.started(), ['09:25', '11:25', '12:10', '12:55', '13:25']);
  assert.equal(f.recorded(), Z('2026-12-02T13:14:30Z'));
});

test('a publication recorded by a scheduled run or by hand is not started for', async () => {
  const f = world(Z('2026-12-02T09:00:00Z'));
  f.runs.push({workflow: 'archive.yml', at: Z('2026-12-02T09:19:00Z')});   // not started by the clock
  await f.run({runMs: 3 * HOUR});
  assert.deepEqual(f.started(), ['11:25']);
  assert.deepEqual(f.asked.map(hhmm), ['09:00', '09:25', '11:25']);
});

test('a clock that begins with the live publication not recorded starts the recorder at once', async () => {
  const f = world(Z('2026-12-02T09:40:00Z'));
  f.forget();   // also: no archive branch yet
  await f.run({runMs: HOUR});
  assert.deepEqual(f.started(), ['09:40']);
  assert.equal(f.recorded(), Z('2026-12-02T09:14:30Z'));
  assert.deepEqual(f.asked.map(hhmm), ['09:40', '10:25']);
});

test('a failed start is tried again on the next round; a rate limit is waited out', async () => {
  const f = world(Z('2026-12-02T09:00:00Z'));
  const dispatch = f.gh.dispatch;
  let fail = true;
  f.gh.dispatch = async (workflow, inputs) => { if (workflow === 'archive.yml' && fail) { fail = false; throw new Error('GitHub HTTP 502'); } return dispatch(workflow, inputs); };
  const counts = await f.run({runMs: 2 * HOUR});
  assert.deepEqual(f.started(), ['09:30']);
  assert.deepEqual([counts.archives, counts.archiveFailures, counts.failures], [1, 1, 0]);
  const g = world(Z('2026-12-02T09:00:00Z'));
  const last = g.gh.lastRecordedAt;
  let limited = true;
  g.gh.lastRecordedAt = async () => { if (limited && g.now() >= Z('2026-12-02T09:25:00Z')) { limited = false; throw Object.assign(new Error('GitHub rate limit (HTTP 403)'), {retryAfterMs: 15 * MIN}); } return last(); };
  await g.run({runMs: 2 * HOUR});
  assert.deepEqual(g.started(), ['09:40']);
});

test('a start answered with 422 every time is tried on three rounds, then once every 45 minutes; counted apart, it does not fail the run', async () => {
  assert.equal(ARCHIVE_FAILURES, 3);
  // An archive.yml without the input `clock` answers the start with 422.
  const f = world(Z('2026-12-02T09:00:00Z'));
  const dispatch = f.gh.dispatch, tried = [];
  f.gh.dispatch = async (workflow, inputs) => { if (workflow === 'archive.yml') { tried.push(hhmm(f.now())); throw http(422); } return dispatch(workflow, inputs); };
  const lines = [];
  assert.equal(await clockCommand({gh: f.gh, env: {}, log: l => lines.push(l), run: f.run}), 0, 'the run is not failed');
  assert.deepEqual(tried, ['09:25', '09:30', '09:35', '10:20', '11:05', '11:50', '12:35', '13:20', '14:05']);
  assert.deepEqual(f.asked.map(hhmm), ['09:00', ...tried], 'one read before each try');
  assert.match(lines.at(-1), /collection started 3 times, copy job 17 times, recorder 0 times, failures 0, recorder failures 9$/);
  assert.equal(lines.filter(l => l.startsWith('::warning title=collection clock::archive: GitHub HTTP 422')).length, 9);
});

test('a round that succeeds ends the wait; a 502 between two 422s does not', async () => {
  const f = world(Z('2026-12-02T09:00:00Z'));
  const dispatch = f.gh.dispatch, failedAt = [];
  // The first four starts are answered with 422, and the one at 13:25.
  f.gh.dispatch = async (workflow, inputs) => {
    if (workflow === 'archive.yml' && (failedAt.length < 4 || hhmm(f.now()) === '13:25')) { failedAt.push(hhmm(f.now())); throw http(422); }
    return dispatch(workflow, inputs);
  };
  const counts = await f.run();
  assert.deepEqual(failedAt, ['09:25', '09:30', '09:35', '10:20', '13:25']);
  assert.deepEqual(f.started(), ['11:05', '11:25', '13:30']);
  assert.deepEqual([counts.archives, counts.archiveFailures, counts.failures], [3, 5, 0]);
  assert.deepEqual(f.points(), ['07:14', '09:14', '11:14', '13:14']);
  // 422, 502, 422, 422: the wait begins after the third 422.
  const g = world(Z('2026-12-02T09:00:00Z'));
  const start = g.gh.dispatch, answers = [422, 502, 422, 422], tried = [];
  g.gh.dispatch = async (workflow, inputs) => { if (workflow === 'archive.yml' && answers.length) { tried.push(hhmm(g.now())); throw http(answers.shift()); } return start(workflow, inputs); };
  await g.run({runMs: 2 * HOUR});
  assert.deepEqual(tried, ['09:25', '09:30', '09:35', '09:40']);
  assert.deepEqual(g.started(), ['10:25']);
});

test('a read answered with 502 or timing out is tried again on every round, and is counted apart', async () => {
  const f = world(Z('2026-12-02T09:00:00Z')), read = [];
  f.gh.lastRecordedAt = async () => { read.push(hhmm(f.now())); throw read.length % 2 ? http(502) : new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
  const lines = [];
  assert.equal(await clockCommand({gh: f.gh, env: {}, log: l => lines.push(l), run: f.run}), 0, 'the run is not failed');
  assert.equal(read.length, 66);
  assert.deepEqual(read.slice(0, 4), ['09:00', '09:05', '09:10', '09:15']);
  assert.match(lines.at(-1), /collection started 3 times, copy job 17 times, recorder 0 times, failures 0, recorder failures 66$/);
});

test('when an outage ends, the next round records the publication still showing', async () => {
  // The recorder's read fails from 09:20 to 11:07 (502, timeouts). The 09:13
  // publication shows until 11:16. With a wait of 45 minutes after three
  // failures the tries were 09:25, 09:30, 09:35, 10:20, 11:05 and 11:50, and
  // the 09:13 publication was not recorded.
  const f = world(Z('2026-12-02T09:00:00Z'));
  const last = f.gh.lastRecordedAt;
  let n = 0;
  f.gh.lastRecordedAt = async () => {
    if (f.now() >= Z('2026-12-02T09:20:00Z') && f.now() < Z('2026-12-02T11:07:00Z')) throw n++ % 2 ? http(502) : new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    return last();
  };
  const counts = await f.run();
  assert.deepEqual(f.started(), ['11:10', '11:25', '13:25']);
  assert.deepEqual(f.points(), ['07:14', '09:14', '11:14', '13:14'], 'every publication');
  assert.deepEqual([counts.archiveFailures, counts.failures], [21, 0]);
});

test('rate limits are not counted towards the wait: after each, the next try is when the limit ends', async () => {
  const f = world(Z('2026-12-02T09:00:00Z'));
  const last = f.gh.lastRecordedAt, limited = [];
  // From 09:25 the read is told four times to come back in a minute.
  f.gh.lastRecordedAt = async () => {
    if (f.now() >= Z('2026-12-02T09:25:00Z') && limited.length < 4) { limited.push(hhmm(f.now())); throw Object.assign(new Error('GitHub rate limit (HTTP 403)'), {status: 403, retryAfterMs: MIN}); }
    return last();
  };
  const counts = await f.run({runMs: 2 * HOUR});
  assert.deepEqual(limited, ['09:25', '09:30', '09:35', '09:40']);
  assert.deepEqual(f.started(), ['09:45']);
  assert.deepEqual([counts.archiveFailures, counts.failures], [4, 0]);
});

test('the collection\'s and the copy job\'s failures still fail the run; the recorder\'s do not', async () => {
  const lines = [];
  const run = counts => async () => counts;
  assert.equal(await clockCommand({gh: {}, env: {}, log: l => lines.push(l), run: run({collections: 3, mirrors: 17, archives: 0, failures: 20, archiveFailures: 61})}), 0);
  assert.match(lines.join('\n'), /failures 20, recorder failures 61$/);
  assert.doesNotMatch(lines.join('\n'), /too many failures/);
  assert.equal(await clockCommand({gh: {}, env: {}, log: () => {}, run: run({collections: 3, mirrors: 17, archives: 3, failures: 21, archiveFailures: 0})}), 1);
});

test('a rate limit met by the recorder\'s calls holds back the collection and the copy job too: the token is one', async () => {
  const f = world(Z('2026-12-02T09:00:00Z')), read = [];
  // The read is told to come back in an hour, every time.
  f.gh.lastRecordedAt = async () => { read.push(hhmm(f.now())); throw Object.assign(new Error('GitHub rate limit (HTTP 403)'), {retryAfterMs: 60 * MIN}); };
  const counts = await f.run();
  const at = workflow => f.calls.filter(c => c.workflow === workflow).map(c => hhmm(c.at));
  // Without the limit: the collection at 09:00, 10:50 and 12:40, the copy job 17 times.
  assert.deepEqual(at('collect.yml'), ['09:00', '11:00', '13:00']);
  assert.deepEqual(at('hydropac-mirror.yml'), ['09:00', '10:00', '11:00', '12:00', '13:00', '14:00']);
  assert.deepEqual(read, ['09:00', '10:00', '11:00', '12:00', '13:00', '14:00']);
  assert.deepEqual([counts.archiveFailures, counts.failures], [6, 0]);
  assert.ok(f.now() - Z('2026-12-02T09:00:00Z') <= 330 * MIN + 1000, 'the clock ends on time');
});

test('a rate limit met by the collection\'s calls holds back the recorder too: no read and no start on that round', async () => {
  const f = world(Z('2026-12-02T09:00:00Z'));
  const last = f.gh.lastCollectionAt;
  let limited = true;
  // On the round the recorder is due (09:25), the collection's call is told to come back in 15 minutes.
  f.gh.lastCollectionAt = async () => { if (limited && f.now() >= Z('2026-12-02T09:25:00Z')) { limited = false; throw Object.assign(new Error('GitHub rate limit (HTTP 403)'), {retryAfterMs: 15 * MIN}); } return last(); };
  const counts = await f.run({runMs: 2 * HOUR});
  assert.deepEqual(f.asked.map(hhmm), ['09:00', '09:40', '10:25']);
  assert.deepEqual(f.started(), ['09:40']);
  assert.deepEqual([counts.failures, counts.archiveFailures], [1, 0]);
});

test('a refusal of the recorder\'s calls does not stop the clock; the recorder is left alone for that run', async () => {
  const f = world(Z('2026-12-02T09:00:00Z'));
  let refusals = 0;
  f.gh.lastRecordedAt = async () => { refusals++; throw Object.assign(new Error('GitHub refused (HTTP 403)'), {refused: true}); };
  const counts = await f.run();
  assert.equal(refusals, 1);
  assert.deepEqual([counts.archiveFailures, counts.failures], [1, 0]);
  assert.deepEqual(f.started(), []);
  assert.equal(counts.collections, 3, 'the collection is started as before');
  assert.equal(counts.mirrors, 17);
});

test('the GitHub call: the newest point of the archive branch, nothing from the site', async () => {
  const seen = [];
  const latest = {buildAt: '2026-12-08T13:16:06.282Z', sha256: 'a'.repeat(64), point: 'points/2026/12/08/131606Z-aaaaaaaaaaaaaaaa.json'};
  const fetcher = async (url, init) => {
    seen.push([init.method, url]);
    if (url.includes('/contents/')) return new Response(JSON.stringify({encoding: 'base64', content: Buffer.from(JSON.stringify(latest, null, 1)).toString('base64').replace(/(.{60})/g, '$1\n')}), {status: 200});
    return new Response(null, {status: 204});
  };
  const gh = github({token: 't', repo: 'o/r', fetcher});
  assert.equal(await gh.lastRecordedAt(), Z('2026-12-08T13:16:06.282Z'));
  await gh.dispatch('archive.yml', {clock: 'true'});
  assert.deepEqual(seen, [['GET', 'https://api.github.com/repos/o/r/contents/v1/latest.json?ref=archive'], ['POST', 'https://api.github.com/repos/o/r/actions/workflows/archive.yml/dispatches']]);
  const none = github({token: 't', repo: 'o/r', fetcher: async () => new Response('{}', {status: 404})});
  assert.equal(await none.lastRecordedAt(), null, 'no archive branch yet');
  const down = github({token: 't', repo: 'o/r', fetcher: async () => new Response('', {status: 502})});
  await assert.rejects(down.lastRecordedAt(), /HTTP 502/);
  // The errors carry the status: the clock tells a 4xx that waiting does not change from the rest by it.
  const answer = (status, headers = {}) => github({token: 't', repo: 'o/r', fetcher: async () => new Response('', {status, headers})}).dispatch('archive.yml', {clock: 'true'}).catch(e => [e.status, Boolean(e.refused), Boolean(e.retryAfterMs)]);
  assert.deepEqual(await answer(422), [422, false, false]);
  assert.deepEqual(await answer(404), [404, false, false]);
  assert.deepEqual(await answer(502), [502, false, false]);
  assert.deepEqual(await answer(403), [403, true, false]);
  assert.deepEqual(await answer(403, {'retry-after': '60'}), [403, false, true]);
  assert.deepEqual(await answer(429), [429, false, true]);
});

test('the clock starts the recorder unless ARCHIVE_CLOCK is off', async () => {
  const asked = [];
  const run = async options => { asked.push([options.archive, options.mirror]); return {collections: 0, mirrors: 0, archives: 0, failures: 0}; };
  const lines = [];
  await clockCommand({gh: {}, env: {}, log: l => lines.push(l), run});
  await clockCommand({gh: {}, env: {ARCHIVE_CLOCK: 'off'}, log: () => {}, run});
  await clockCommand({gh: {}, env: {ARCHIVE_CLOCK: ' OFF '}, log: () => {}, run});
  await clockCommand({gh: {}, env: {NGA_HYDROPAC: 'off'}, log: () => {}, run});
  assert.deepEqual(asked, [[true, true], [false, true], [false, true], [true, false]]);
  assert.match(lines.join('\n'), /recorder 0 times/);
});

test('workflows: the clock passes ARCHIVE_CLOCK; the recorder skips the clock\'s starts while it is off and keeps its schedule, group and permissions', () => {
  const clock = readFileSync(new URL('../.github/workflows/collect-clock.yml', import.meta.url), 'utf8');
  assert.match(clock, /- name: Run the clock\n        id: clock\n        env:\n(?: {10}.*\n)* {10}ARCHIVE_CLOCK: \$\{\{ vars\.ARCHIVE_CLOCK \}\}\n(?: {10}.*\n)* {8}run: node tools\/collect-clock\.mjs run\n/);
  assert.match(clock, /permissions:\n  contents: read\n  actions: write\n/);
  const archive = readFileSync(new URL('../.github/workflows/archive.yml', import.meta.url), 'utf8');
  assert.match(archive, /\n  workflow_dispatch:\n    inputs:\n      clock:\n        description: .*\n        type: boolean\n        default: false\n/);
  assert.match(archive, /\njobs:\n  archive:\n(?:    #.*\n)*    if: \$\{\{ !\(inputs\.clock && vars\.ARCHIVE_CLOCK == 'off'\) \}\}\n/);
  assert.ok(archive.includes("\nrun-name: archive-${{ inputs.clock && 'clock' || github.event_name }}\n"), 'the clock\'s runs can be told apart in the list of runs');
  assert.ok(archive.includes("\n  schedule:\n    - cron: '41 1-23/2 * * *'\n    - cron: '7 0-22/2 * * *'\n"), 'the schedule stays');
  assert.ok(archive.includes('\npermissions:\n  contents: write\nconcurrency:\n  group: notam-archive\n  cancel-in-progress: false\n'));
  assert.doesNotMatch(archive, /actions:/, 'the recorder cannot start runs');
});

test('the clock is one file: collect.yml checks out only it for the kick', () => {
  const source = readFileSync(new URL('../tools/collect-clock.mjs', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map(m => m[1]);
  assert.ok(imports.length >= 2);
  assert.deepEqual(imports.filter(name => !name.startsWith('node:')), []);
  assert.doesNotMatch(source, /\bimport\(/);
  const collect = readFileSync(new URL('../.github/workflows/collect.yml', import.meta.url), 'utf8');
  assert.match(collect, /sparse-checkout: tools\/collect-clock\.mjs\n/);
});
