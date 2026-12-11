// Past points as snapshots: the schedule (history/replay-plan.mjs), the source
// items written for the compiler (replay-emit.mjs), the check of the compiled
// branch (compiled.mjs) and the recording into a history-view checkout
// (replay-record.mjs), on the rows of tests/fixtures/history-replay. The
// compiler is private; a stand-in compiles each item to an object of the
// published shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync, gunzipSync} from 'node:zlib';
import {readFileSync, mkdirSync, writeFileSync, readdirSync, existsSync, rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {replayAt, srcHash, REPLAY_SOURCE} from '../history/replay-src.mjs';
import {pointsBetween, isPoint, replayRange, missingDays, replayFacts, chunks, REPLAY_ORIGIN, PARTIAL_DAYS} from '../history/replay-plan.mjs';
import {emit} from '../history/replay-emit.mjs';
import {checkCompiled, compiledItems} from '../history/compiled.mjs';
import {recordPoints, compiledFor} from '../history/replay-record.mjs';
import {latest, rebuild, readPoint, loadEntryFile, dayIndex} from '../archive/store.mjs';
import {assembleSection, sectionText, SECTION_NAMES} from '../archive/format.mjs';
import {T, DAY, sha256, tmp, dayText, compile, world, ARCHIVE_FIRST, COLLECTOR} from './history-replay-world.mjs';

const ROOT = new URL('..', import.meta.url).pathname;

test('the points: odd UTC hours, every 2 (or 6) hours, in [from, until)', () => {
  const p = pointsBetween(T('2024-06-01T00:00:00Z'), T('2024-06-02T00:00:00Z'));
  assert.equal(p.length, 12);
  assert.deepEqual([p[0], p.at(-1)], [T('2024-06-01T01:00:00Z'), T('2024-06-01T23:00:00Z')]);
  assert.deepEqual(pointsBetween(T('2024-06-01T00:00:00Z'), T('2024-06-02T00:00:00Z'), 6).map((t) => new Date(t).getUTCHours()), [1, 7, 13, 19]);
  // From and until inside a day; until excluded.
  assert.deepEqual(pointsBetween(T('2024-06-01T03:00:00Z'), T('2024-06-01T07:00:00Z')), [T('2024-06-01T03:00:00Z'), T('2024-06-01T05:00:00Z')]);
  assert.ok(isPoint(T('2024-06-01T13:00:00Z')) && !isPoint(T('2024-06-01T12:00:00Z')) && !isPoint(T('2024-06-01T03:00:00Z'), 6));
  assert.throws(() => pointsBetween(0, DAY, 5), /every must be/);
});

test('the range ends at the earlier of 00:00 after the last day read and the archive\'s first point', () => {
  const state = {firstDay: '2023-12-11', days: {'2023-12-11': {}, '2023-12-18': {}, '2023-12-19': {}, '2023-12-21': {}}};
  assert.deepEqual(replayRange(state, '2026-12-02T11:14:34.483Z'), {from: T('2023-12-11T00:00:00Z'), until: T('2023-12-22T00:00:00Z'), afterRead: T('2023-12-22T00:00:00Z'), archive: T('2026-12-02T11:14:34.483Z')});
  assert.equal(replayRange(state, '2023-12-19T11:14:34.483Z').until, T('2023-12-19T11:14:34.483Z'));
  // The last point before the archive's first (11:14): 11:00.
  const r = replayRange(state, '2023-12-19T11:14:34.483Z');
  assert.equal(pointsBetween(r.from, r.until).at(-1), T('2023-12-19T11:00:00Z'));
  assert.deepEqual(missingDays(state), [{from: '2023-12-12', to: '2023-12-17'}, {from: '2023-12-20', to: '2023-12-20'}]);
  const facts = replayFacts(state, T('2024-06-08T00:00:00Z') - 1);
  assert.deepEqual(facts, {origin: REPLAY_ORIGIN, firstDay: '2023-12-11', missingDays: missingDays(state), partialUntil: new Date(T('2023-12-11T00:00:00Z') + PARTIAL_DAYS * DAY).toISOString(), partial: true});
  assert.equal(facts.partialUntil, '2024-06-08T00:00:00.000Z');
  assert.equal(replayFacts(state, T('2024-06-08T00:00:00Z')).partial, false);
  assert.throws(() => replayRange({days: {}}, '2026-12-02T00:00:00Z'), /no day read/);
  assert.throws(() => replayRange(state, undefined), /firstBuildAt/);
  // Chunks of whole days, the last one cut at the range's end.
  const c = chunks({from: T('2024-01-01T00:00:00Z'), until: T('2024-03-05T11:14:00Z')}, 2, 30);
  assert.deepEqual(c.map((x) => [x.from, x.to, x.points]), [['2024-01-01', '2024-01-31', 360], ['2024-01-31', '2024-03-01', 360], ['2024-03-01', '2024-03-06', 4 * 12 + 6]]);
});

test('the source items: each first sight only, in the file of its day', () => {
  const w = world();
  const points = pointsBetween(w.range.from, w.range.until);
  assert.equal(w.summary.points, points.length);
  assert.equal(points.at(-1), T('2024-06-02T11:00:00Z'));
  const written = [];
  for (const d of w.summary.days) {
    const file = path.join(w.src, ...d.day.split('-')) + '.ndjson';
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(lines.length, d.items);
    written.push(...lines.map(srcHash));
  }
  assert.equal(new Set(written).size, written.length, 'no item twice');
  // Every item of every point is among them, and was first written on or before its point's day.
  const firstDay = new Map();
  for (const d of w.summary.days) for (const l of readFileSync(path.join(w.src, ...d.day.split('-')) + '.ndjson', 'utf8').split('\n').filter(Boolean)) firstDay.set(srcHash(JSON.parse(l)), d.day);
  let total = 0;
  for (const at of points) for (const item of replayAt(w.index, at).items) { total++; assert.ok(firstDay.get(srcHash(item)) <= dayText(at)); }
  assert.ok(total > written.length, 'repeats are not written');
  const summary = JSON.parse(readFileSync(path.join(w.src, `emit-${dayText(w.range.from)}.json`), 'utf8'));
  assert.equal(summary.items, written.length);
  assert.equal(summary.collector, COLLECTOR);
  // Files are written once.
  assert.throws(() => emit({index: w.index, from: w.range.from, until: w.range.until, out: w.src}), /EEXIST/);
});

test('history-compiled is checked against its manifest', () => {
  const w = world();
  const checked = checkCompiled(w.compiled);
  assert.equal(checked.manifest.items, w.summary.items);
  assert.equal(checked.where.size, w.summary.items);
  const broken = (change) => {
    const dir = tmp('replay-broken-');
    compile(w.src, dir);
    change(dir);
    return () => checkCompiled(dir);
  };
  const first = w.manifest.outputs[0].path;
  assert.throws(broken((d) => writeFileSync(path.join(d, 'v1', 'items', 'extra.gz'), '')), /items\/extra\.gz: not in the manifest/);
  assert.throws(broken((d) => writeFileSync(path.join(d, 'v1', first), gzipSync('{"src":"x"}\n'))), /sha256 does not match/);
  assert.throws(broken((d) => rmSync(path.join(d, 'v1', first))), /missing/);
  const edit = (f) => (d) => { const file = path.join(d, 'v1', 'manifest.json'); writeFileSync(file, JSON.stringify(f(JSON.parse(readFileSync(file, 'utf8'))))); };
  assert.throws(broken(edit((m) => ({...m, schema: 'other'}))), /schema/);
  assert.throws(broken(edit((m) => ({...m, items: m.items + 1}))), /items/);
  assert.throws(broken(edit((m) => { m.outputs[0].lines++; return m; })), /lines, the manifest says/);
  assert.throws(broken(edit((m) => { m.outputs[0].ndjsonSha256 = '0'.repeat(64); return m; })), /sha256 of its lines/);
  // The same src in two files.
  assert.throws(broken((d) => {
    const m = JSON.parse(readFileSync(path.join(d, 'v1', 'manifest.json'), 'utf8'));
    const a = gunzipSync(readFileSync(path.join(d, 'v1', m.outputs[0].path))).toString();
    const plain = Buffer.from(a.split('\n')[0] + '\n'), packed = gzipSync(plain);
    const rel = 'items/2099/01/01.ndjson.gz';
    mkdirSync(path.dirname(path.join(d, 'v1', rel)), {recursive: true});
    writeFileSync(path.join(d, 'v1', rel), packed);
    m.inputs.push({path: '2099/01/01.ndjson', sha256: 'x', lines: 1});
    m.outputs.push({path: rel, sha256: sha256(packed), ndjsonSha256: sha256(plain), lines: 1});
    m.items++;
    writeFileSync(path.join(d, 'v1', 'manifest.json'), JSON.stringify(m));
  }), /in v1\/items\/.* and v1\/items\/2099/);
  // The command line.
  const ok = spawnSync(process.execPath, ['history/compiled.mjs', '--dir', w.compiled], {cwd: ROOT, encoding: 'utf8'});
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /matches its manifest/);
});

test('compiled items are looked up by src; a missing one is listed', () => {
  const w = world();
  const checked = checkCompiled(w.compiled);
  const lookup = compiledItems(w.compiled, checked);
  const at = T('2024-06-01T23:00:00Z');
  const payload = replayAt(w.index, at);
  const items = compiledFor(payload, lookup);
  assert.deepEqual(items.map((i) => i.id), payload.items.map((i) => i.id));
  const reads = lookup.fileReads;
  compiledFor(payload, lookup);
  assert.equal(lookup.fileReads, reads, 'the items of the last point are kept');
  checked.where.delete(srcHash(payload.items[0]));
  const fresh = compiledItems(w.compiled, checked);
  assert.throws(() => compiledFor(payload, fresh), (e) => e.missing.length === 1 && e.missing[0] === `${srcHash(payload.items[0])} ${payload.items[0].location} ${payload.items[0].id}`);
  // An item compiled from another source is refused.
  const swapped = {take: (srcs) => srcs.map(() => JSON.stringify({id: 'X0000/00', location: 'RJJJ', dataset: 'aviation'}))};
  assert.throws(() => compiledFor(payload, swapped), /is not the compiled/);
});

/** Each point of a view: rebuilt byte for byte, and each tab as a reader builds it equals the snapshot's tab and site.sections. */
function checkView(view) {
  const points = [];
  for (const f of readdirSync(path.join(view, 'v1', 'index'), {recursive: true}).filter((f) => f.endsWith('.json')).sort())
    points.push(...JSON.parse(readFileSync(path.join(view, 'v1', 'index', f), 'utf8')).points);
  for (const p of points) {
    const {point, bytes} = rebuild(view, p.point);
    const text = bytes.toString('utf8');
    const files = point.files.map((f) => loadEntryFile(view, f));
    const keyframe = point.delta ? readPoint(view, point.delta.from) : null;
    assert.equal(point.site.sectionsFrom, 'snapshot');
    for (const name of SECTION_NAMES) {
      const tab = assembleSection(point, files, keyframe, name);
      assert.equal(tab, sectionText(text, name));
      const s = point.site.sections.find((x) => x.name === name);
      assert.deepEqual([s.decodedSha256, s.decodedByteLength], [sha256(Buffer.from(tab)), Buffer.byteLength(tab)]);
    }
  }
  return points;
}

test('recording: oldest first, only adding, each point rebuilt and its tabs checked', () => {
  const w = world();
  const view = tmp('replay-view-');
  const checked = checkCompiled(w.compiled);
  const args = {view, index: w.index, state: w.state, archiveFirstBuildAt: ARCHIVE_FIRST, compiledDir: w.compiled, checked, collector: COLLECTOR};
  // A run that stops at a day, then the next goes on.
  const first = recordPoints({...args, deadline: Infinity, to: T('2024-05-31T00:00:00Z')});
  assert.equal(first.recorded, 12);
  assert.equal(first.last, '2024-05-30T23:00:00.000Z');
  assert.ok(existsSync(path.join(view, 'README.md')));
  const second = recordPoints({...args, deadline: performance.now() + 1e9});
  const all = pointsBetween(w.range.from, w.range.until);
  assert.equal(first.recorded + second.recorded, all.length);
  assert.equal(second.left, 0);
  assert.equal(latest(view).buildAt, new Date(all.at(-1)).toISOString());
  assert.equal(latest(view).firstBuildAt, new Date(all[0]).toISOString());
  const points = checkView(view);
  assert.deepEqual(points.map((p) => Date.parse(p.buildAt)), all);
  // Nothing left: nothing recorded.
  assert.equal(recordPoints(args).recorded, 0);
  // The snapshot of a point.
  const {point, bytes} = rebuild(view, dayIndex(view, '2024-06-01T23:00:00Z').at(-1).point);
  const snap = JSON.parse(bytes.toString('utf8'));
  assert.deepEqual(Object.keys(snap), ['schemaVersion', 'buildAt', 'fixedSnapshot', 'replay', 'aviation', 'maritime']);
  assert.deepEqual(snap.replay, {...replayFacts(w.state, T('2024-06-01T23:00:00Z')), compilerRevision: 'c'.repeat(64), collectorCommit: COLLECTOR});
  assert.equal(snap.replay.partial, true);
  assert.equal(snap.aviation.source, REPLAY_SOURCE);
  const payload = replayAt(w.index, T('2024-06-01T23:00:00Z'));
  assert.deepEqual(Object.keys(snap.aviation), Object.keys(payload));
  assert.deepEqual(snap.aviation.items.map((i) => i.id), payload.items.map((i) => i.id));
  assert.equal(snap.aviation.fetchedAt, T('2024-06-01T23:00:00Z'));
  assert.deepEqual(snap.maritime, {items: []});
  assert.equal(point.via, 'history-replay');
  assert.deepEqual(point.site.sections.map((s) => [s.name, s.keys]), [['aviation', ['aviation']], ['maritime', ['maritime']]]);
  // A first day is for an empty checkout only.
  assert.throws(() => recordPoints({...args, from: T('2024-06-01T00:00:00Z')}), /empty history-view/);
});

test('recording stops at a point whose items are not compiled, and lists them', () => {
  const w = world();
  const view = tmp('replay-view-');
  // Compiled from the first day's source items only.
  const part = tmp('replay-part-');
  const day = w.summary.days[0].day;
  mkdirSync(path.join(part, ...day.split('-').slice(0, 2)), {recursive: true});
  writeFileSync(path.join(part, ...day.split('-')) + '.ndjson', readFileSync(path.join(w.src, ...day.split('-')) + '.ndjson'));
  const compiled = tmp('replay-compiled-');
  compile(part, compiled);
  const args = {view, index: w.index, state: w.state, archiveFirstBuildAt: ARCHIVE_FIRST, compiledDir: compiled, collector: COLLECTOR};
  const firstNew = w.summary.days.find((d) => d.items > 0 && d.day > day);
  assert.throws(() => recordPoints(args), (e) => e.message.startsWith(firstNew.day) && e.missing.length > 0 && / [A-Z]{4} [A-Z]?\d{4}\/\d{2}$/.test(e.missing[0]));
  // The points before it were recorded and are whole.
  assert.ok(latest(view).buildAt < `${firstNew.day}T23`);
  checkView(view);
});

test('recording stops when the rows list a NOTAMR or NOTAMC with what it names', () => {
  const w = world();
  const at = T('2024-06-01T23:00:00Z');
  const active = w.index.entries.filter((e) => e.issued <= at && at < e.listUntil && at < e.removedAt);
  const target = active.find((e) => e.kind === 'N');
  // A NOTAMC naming a listed notice, listed with it.
  const index = {...w.index, noticeCache: new Map(), entries: [...w.index.entries, {...target, kind: 'C', ref: target.number, number: 'Z9999/24', id: 'Z9999/24', seq: '1', removedAt: Infinity}]};
  assert.throws(() => recordPoints({view: tmp('replay-view-'), index, state: w.state, archiveFirstBuildAt: ARCHIVE_FIRST, compiledDir: w.compiled, collector: COLLECTOR}),
    /NOTAMR\/NOTAMC listed with the notice they name/);
});

test('the command lines: plan, write, check, record', () => {
  const w = world();
  const latestFile = path.join(tmp('replay-archive-'), 'latest.json');
  writeFileSync(latestFile, JSON.stringify({firstBuildAt: ARCHIVE_FIRST}));
  const node = (args) => spawnSync(process.execPath, ['--no-warnings', '--experimental-transform-types', '--import', './runtime/register.mjs', ...args], {cwd: ROOT, encoding: 'utf8'});
  const output = path.join(tmp('replay-out-'), 'out');
  let r = node(['history/replay-plan.mjs', '--state', path.join(w.history, 'v1', 'state.json'), '--archive-latest', latestFile, '--chunk-days', '2', '--output', output]);
  assert.equal(r.status, 0, r.stderr);
  const out = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2)));
  assert.equal(out.until, ARCHIVE_FIRST);
  assert.deepEqual(JSON.parse(out.chunks).map((c) => [c.from, c.to]), [['2024-05-30', '2024-06-01'], ['2024-06-01', '2024-06-03']]);
  const src = tmp('replay-cli-src-');
  for (const c of JSON.parse(out.chunks)) {
    r = node(['history/replay-emit.mjs', '--history', w.history, '--from', c.from, '--to', c.to, '--until', out.until, '--out', src]);
    assert.equal(r.status, 0, r.stderr);
  }
  assert.ok(existsSync(path.join(src, 'emit-2024-05-30.json')) && existsSync(path.join(src, 'emit-2024-06-01.json')));
  const compiled = tmp('replay-cli-compiled-');
  compile(src, compiled);
  const view = tmp('replay-cli-view-');
  const summary = path.join(tmp('replay-sum-'), 's');
  r = node(['history/replay-record.mjs', '--history', w.history, '--compiled', compiled, '--archive-latest', latestFile, '--view', view, '--collector', COLLECTOR, '--summary', summary, '--output', output]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(output, 'utf8'), new RegExp(`recorded=${out.points}\nlast=2024-06-02T11:00:00.000Z\nmore=false\n`));
  assert.match(readFileSync(summary, 'utf8'), /Recorded \d+ past points up to 2024-06-02T11:00:00.000Z; 0 left/);
  // A missing item: the error and the list.
  const lacking = tmp('replay-cli-lacking-');
  compile(src, lacking);
  const m = JSON.parse(readFileSync(path.join(lacking, 'v1', 'manifest.json'), 'utf8'));
  const row = m.outputs.findLast((o) => o.lines > 0);
  const lastFile = path.join(lacking, 'v1', row.path);
  const kept = gunzipSync(readFileSync(lastFile)).toString().split('\n').filter(Boolean).slice(1).map((l) => l + '\n').join('');
  writeFileSync(lastFile, gzipSync(kept));
  Object.assign(row, {sha256: sha256(readFileSync(lastFile)), ndjsonSha256: sha256(kept), lines: row.lines - 1});
  m.items--;
  writeFileSync(path.join(lacking, 'v1', 'manifest.json'), JSON.stringify(m));
  r = node(['history/replay-record.mjs', '--history', w.history, '--compiled', lacking, '--archive-latest', latestFile, '--view', tmp('replay-cli-view-'), '--collector', COLLECTOR]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^::error::2024-06-0\dT\d\d:00:00\.000Z: 1 source items are not in history-compiled%0A[a-f0-9]{64} [A-Z]{4} [A-Z]?\d{4}\/\d{2}$/m);
  assert.match(r.stderr, /Not in history-compiled \(srcHash location number\):\n[a-f0-9]{64} [A-Z]{4} /);
});
