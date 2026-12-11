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
import {spawnSync, execFileSync} from 'node:child_process';
import path from 'node:path';
import {replayAt, srcHash, REPLAY_SOURCE} from '../history/replay-src.mjs';
import {pointsBetween, isPoint, replayRange, missingDays, replayFacts, chunks, planChunks, pointsLeft, MAX_CHUNKS, REPLAY_ORIGIN, PARTIAL_DAYS} from '../history/replay-plan.mjs';
import {emit} from '../history/replay-emit.mjs';
import {sealSource} from '../history/replay-seal.mjs';
import {checkCompiled, compiledItems, SOURCE_FILE} from '../history/compiled.mjs';
import {recordPoints, compiledFor} from '../history/replay-record.mjs';
import {latest, rebuild, readPoint, loadEntryFile, dayIndex, record} from '../archive/store.mjs';
import {assembleSection, sectionText, SECTION_NAMES} from '../archive/format.mjs';
import {T, DAY, sha256, tmp, dayText, compile, world, writeSource, historyDir, ARCHIVE_FIRST, COLLECTOR, HISTORY} from './history-replay-world.mjs';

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
  const state = {firstDay: '2023-12-11', done: true, days: {'2023-12-11': {}, '2023-12-18': {}, '2023-12-19': {}, '2023-12-21': {}}};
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
  assert.throws(() => replayRange({done: true, days: {}}, '2026-12-02T00:00:00Z'), /no day read/);
  // Nothing before the history branch is read to its end.
  for (const done of [false, undefined, 'true']) assert.throws(() => replayRange({...state, done}, '2026-12-02T00:00:00Z'), /not read to its end/);
  assert.throws(() => replayRange(state, undefined), /firstBuildAt/);
  // Chunks of whole days, the last one cut at the range's end.
  const c = chunks({from: T('2024-01-01T00:00:00Z'), until: T('2024-03-05T11:14:00Z')}, 2, 30);
  assert.deepEqual(c.map((x) => [x.from, x.to, x.points]), [['2024-01-01', '2024-01-31', 360], ['2024-01-31', '2024-03-01', 360], ['2024-03-01', '2024-03-06', 4 * 12 + 6]]);
  // A matrix takes 1 to MAX_CHUNKS jobs: checked when planning.
  assert.deepEqual(planChunks({from: T('2024-01-01T00:00:00Z'), until: T('2024-03-05T11:14:00Z')}, 2, 30), c);
  assert.throws(() => planChunks({from: T('2024-01-01T00:00:00Z'), until: T('2024-01-01T01:00:00Z')}), /No point to replay/);
  const long = {from: T('2024-01-01T00:00:00Z'), until: T('2024-01-01T00:00:00Z') + (MAX_CHUNKS + 1) * DAY};
  assert.equal(planChunks({...long, until: long.until - DAY}, 2, 1).length, MAX_CHUNKS);
  assert.throws(() => planChunks(long, 2, 1), /257 chunks; a matrix takes at most 256/);
  // The points left after the newest one recorded.
  assert.equal(pointsLeft(r, null), pointsBetween(r.from, r.until).length);
  assert.equal(pointsLeft(r, '2023-12-19T09:00:00.000Z'), 1);
  assert.equal(pointsLeft(r, '2023-12-19T11:00:00.000Z'), 0);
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

test('the source items are sealed: every chunk planned, one history commit, the files they wrote', () => {
  const w = world();
  // One chunk a day, written into one directory (as the workflow merges the artifacts).
  const planned = chunks(w.range, 2, 1);
  const write = (list = planned, extra = () => ({collector: COLLECTOR, history: HISTORY})) => {
    const dir = tmp('replay-seal-');
    for (const c of list) emit({index: w.index, from: T(`${c.from}T00:00:00Z`), until: Math.min(T(`${c.to}T00:00:00Z`), w.range.until), out: dir, extra: extra(c)});
    return dir;
  };
  const dir = write();
  const source = sealSource({dir, history: HISTORY, chunks: planned});
  assert.equal(source.history, HISTORY);
  assert.equal(source.points, planned.reduce((n, c) => n + c.points, 0));
  assert.equal(source.until, ARCHIVE_FIRST);
  assert.deepEqual(source.inputs.map((r) => r.path), planned.map((c) => `${c.from.replaceAll('-', '/')}.ndjson`));
  for (const r of source.inputs) {
    const bytes = readFileSync(path.join(dir, r.path));
    assert.equal(r.sha256, sha256(bytes));
    assert.equal(r.lines, bytes.toString().split('\n').filter(Boolean).length);
  }
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, SOURCE_FILE), 'utf8')), source);
  assert.throws(() => sealSource({dir}), /EEXIST/, 'written once');
  // Refused: a chunk missing, another history commit, a chunk not after the one before, a file no chunk wrote, other hours.
  assert.throws(() => sealSource({dir: write(planned.slice(1)), chunks: planned}), /not the chunks planned/);
  assert.throws(() => sealSource({dir: write(planned.filter((_, i) => i !== 1))}), /does not follow/);
  assert.throws(() => sealSource({dir: write(), history: 'c'.repeat(40)}), /history "b{40}", not "c{40}"/);
  assert.throws(() => sealSource({dir: write(planned, (c) => ({collector: COLLECTOR, history: c === planned[2] ? 'd'.repeat(40) : HISTORY}))}), /emit-2024-06-01\.json: history "d{40}"/);
  assert.throws(() => sealSource({dir: write(planned, () => ({collector: COLLECTOR, history: null}))}), /no history commit/);
  const stray = write();
  writeFileSync(path.join(stray, '2099.ndjson'), '');
  assert.throws(() => sealSource({dir: stray}), /not the days the chunks wrote/);
  assert.throws(() => sealSource({dir: write(), every: 6}), /every 2, not 6/);
  assert.throws(() => sealSource({dir: tmp('replay-seal-')}), /No emit-<day>\.json/);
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
    writeSource(d);
  }), /in v1\/items\/.* and v1\/items\/2099/);
  // replay-src.json: there, and naming the very files the compiler read.
  assert.equal(checked.source.history, HISTORY);
  assert.throws(broken((d) => rmSync(path.join(d, 'v1', SOURCE_FILE))), /replay-src\.json: ENOENT/);
  const editSource = (f) => (d) => { const file = path.join(d, 'v1', SOURCE_FILE); writeFileSync(file, JSON.stringify(f(JSON.parse(readFileSync(file, 'utf8'))))); };
  assert.throws(broken(editSource((x) => ({...x, history: 'main'}))), /no history commit/);
  assert.throws(broken(editSource((x) => ({...x, schema: 'other'}))), /replay-src\.json: schema/);
  assert.throws(broken(editSource((x) => { x.inputs[0].sha256 = '0'.repeat(64); return x; })), /not the compiler's inputs/);
  assert.throws(broken(editSource((x) => { x.inputs.pop(); return x; })), /not the compiler's inputs/);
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
  const args = {view, index: w.index, state: w.state, archiveFirstBuildAt: ARCHIVE_FIRST, compiledDir: w.compiled, checked, collector: COLLECTOR, historyCommit: HISTORY};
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
  assert.deepEqual(snap.replay, {...replayFacts(w.state, T('2024-06-01T23:00:00Z')), compilerRevision: 'c'.repeat(64), historyCommit: HISTORY, collectorCommit: COLLECTOR});
  assert.equal(first.stopped, null);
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

test('recording stops at a point whose items are not compiled, lists them, and keeps the points before', () => {
  const w = world();
  const view = tmp('replay-view-');
  // Compiled from the first day's source items only.
  const part = tmp('replay-part-');
  const day = w.summary.days[0].day;
  mkdirSync(path.join(part, ...day.split('-').slice(0, 2)), {recursive: true});
  writeFileSync(path.join(part, ...day.split('-')) + '.ndjson', readFileSync(path.join(w.src, ...day.split('-')) + '.ndjson'));
  const compiled = tmp('replay-compiled-');
  compile(part, compiled);
  writeSource(compiled);
  const args = {view, index: w.index, state: w.state, archiveFirstBuildAt: ARCHIVE_FIRST, compiledDir: compiled, collector: COLLECTOR, historyCommit: HISTORY};
  const firstNew = w.summary.days.find((d) => d.items > 0 && d.day > day);
  const out = recordPoints(args);
  assert.ok(out.stopped.at.startsWith(firstNew.day) && out.stopped.message.startsWith(out.stopped.at));
  assert.ok(out.stopped.missing.length > 0 && / [A-Z]{4} [A-Z]?\d{4}\/\d{2}$/.test(out.stopped.missing[0]));
  // The points before it were recorded and are whole; the stop is the next point.
  assert.ok(out.recorded > 0);
  assert.equal(latest(view).buildAt, out.last);
  assert.equal(Date.parse(out.last) + 2 * 3600000, Date.parse(out.stopped.at));
  assert.ok(out.left > 0);
  checkView(view);
});

test('recording stops when the rows list a NOTAMR or NOTAMC with what it names', () => {
  const w = world();
  const at = T('2024-06-01T23:00:00Z');
  const active = w.index.entries.filter((e) => e.issued <= at && at < e.listUntil && at < e.removedAt);
  const target = active.find((e) => e.kind === 'N');
  // A NOTAMC naming a listed notice, listed with it.
  const index = {...w.index, noticeCache: new Map(), entries: [...w.index.entries, {...target, kind: 'C', ref: target.number, number: 'Z9999/24', id: 'Z9999/24', seq: '1', removedAt: Infinity}]};
  const out = recordPoints({view: tmp('replay-view-'), index, state: w.state, archiveFirstBuildAt: ARCHIVE_FIRST, compiledDir: w.compiled, collector: COLLECTOR, historyCommit: HISTORY});
  assert.equal(out.recorded, 0);
  assert.match(out.stopped.message, /NOTAMR\/NOTAMC listed with the notice they name/);
});

test('a point that cannot be recorded is taken back; the points before stay', () => {
  const w = world();
  const view = tmp('replay-view-');
  execFileSync('git', ['init', '-q', view]);
  const args = {view, index: w.index, state: w.state, archiveFirstBuildAt: ARCHIVE_FIRST, compiledDir: w.compiled, collector: COLLECTOR, historyCommit: HISTORY};
  recordPoints({...args, to: T('2024-05-31T00:00:00Z')});
  const gitStatus = () => execFileSync('git', ['-C', view, 'status', '--porcelain', '--untracked-files=all'], {encoding: 'utf8'});
  execFileSync('git', ['-C', view, 'add', '-A']);
  execFileSync('git', ['-C', view, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'first day']);
  // The third point of the next day is written, then refused (as when the tabs differ): what it wrote goes.
  let calls = 0;
  const failing = (dir, input) => {
    const result = record(dir, input);
    if (++calls === 3) return {...result, site: null, siteDiffers: ['sections built from the archive']};
    return result;
  };
  const out = recordPoints({...args, recordWith: failing});
  assert.equal(out.recorded, 2);
  assert.equal(out.last, '2024-05-31T03:00:00.000Z');
  assert.match(out.stopped.message, /^2024-05-31T05:00:00\.000Z: the tabs built from the written files differ from the snapshot \(sections built from the archive\)/);
  assert.equal(latest(view).buildAt, out.last);
  checkView(view);
  // Only the two points are new; nothing of the third is left.
  const changed = gitStatus().split('\n').filter(Boolean);
  assert.ok(changed.every((l) => / v1\/(latest\.json|index\/|months\/|entries\/2024\/05\/31\/0[13]0000Z-|points\/2024\/05\/31\/0[13]0000Z-)/.test(l)), changed.join('\n'));
  assert.equal(changed.filter((l) => l.includes('points/')).length, 2);
  // A failure on a new day and month: the new directories and index files go too.
  const fresh = tmp('replay-view-');
  const first = recordPoints({...args, view: fresh, recordWith: (dir, input) => { record(dir, input); throw new Error('disk full'); }});
  assert.equal(first.recorded, 0);
  assert.match(first.stopped.message, /2024-05-30T01:00:00\.000Z: disk full/);
  assert.equal(latest(fresh), null);
  assert.deepEqual(readdirSync(path.join(fresh, 'v1'), {recursive: true, withFileTypes: true}).filter((d) => d.isFile()).map((d) => d.name), []);
});

test('recording refuses another history commit, other hours, a history not read to its end, and another compilerRevision after the points recorded', () => {
  const w = world();
  const view = tmp('replay-view-');
  const args = {view, index: w.index, state: w.state, archiveFirstBuildAt: ARCHIVE_FIRST, compiledDir: w.compiled, collector: COLLECTOR, historyCommit: HISTORY};
  assert.throws(() => recordPoints({...args, historyCommit: 'e'.repeat(40)}), /history-compiled was made from history b{40}, this checkout is at e{40}/);
  assert.throws(() => recordPoints({...args, historyCommit: null}), /history commit is not known/);
  assert.throws(() => recordPoints({...args, every: 6}), /every 2 h, not 6 h/);
  assert.throws(() => recordPoints({...args, state: {...w.state, done: false}}), /not read to its end/);
  assert.equal(latest(view), null, 'nothing written');
  recordPoints({...args, to: T('2024-05-31T00:00:00Z')});
  // Compiled again with another compiler: refused after the points of the first.
  const other = tmp('replay-compiled-');
  compile(w.src, other, {revision: 'd'.repeat(64)});
  assert.throws(() => recordPoints({...args, compiledDir: other}), /newest point recorded has compilerRevision c{64}, history-compiled d{64}; .* new v2\//);
  // Another history commit (compiled again from it): refused too.
  const again = tmp('replay-compiled-');
  compile(w.src, again);
  writeSource(again, {history: 'f'.repeat(40)});
  assert.throws(() => recordPoints({...args, compiledDir: again, historyCommit: 'f'.repeat(40)}), /historyCommit b{40}, history-compiled f{40}/);
  // The same compiler and history, compiled again: it goes on.
  const same = tmp('replay-compiled-');
  compile(w.src, same);
  assert.equal(recordPoints({...args, compiledDir: same}).left, 0);
});

test('the command lines: plan, write, seal, check, record', () => {
  const w = world();
  // The history checkout is a git clone at a commit.
  const gitIn = (cwd, ...args) => execFileSync('git', args, {cwd, encoding: 'utf8', env: {...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid'}});
  gitIn(w.history, 'init', '-q', '-b', 'history');
  gitIn(w.history, 'add', '-A');
  gitIn(w.history, 'commit', '-qm', 'rows');
  const historyCommit = gitIn(w.history, 'rev-parse', 'HEAD').trim();
  const latestFile = path.join(tmp('replay-archive-'), 'latest.json');
  writeFileSync(latestFile, JSON.stringify({firstBuildAt: ARCHIVE_FIRST}));
  const node = (args) => spawnSync(process.execPath, ['--no-warnings', '--experimental-transform-types', '--import', './runtime/register.mjs', ...args], {cwd: ROOT, encoding: 'utf8'});
  const lines = (file) => Object.fromEntries(readFileSync(file, 'utf8').trim().split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2)));
  const output = path.join(tmp('replay-out-'), 'out');
  const stateFile = path.join(w.history, 'v1', 'state.json');
  let r = node(['history/replay-plan.mjs', '--state', stateFile, '--archive-latest', latestFile, '--chunk-days', '2', '--output', output]);
  assert.equal(r.status, 0, r.stderr);
  const out = lines(output);
  assert.equal(out.until, ARCHIVE_FIRST);
  const planned = JSON.parse(out.chunks);
  assert.deepEqual(planned.map((c) => [c.from, c.to]), [['2024-05-30', '2024-06-01'], ['2024-06-01', '2024-06-03']]);
  // Too many chunks for a matrix, or a history not read to its end: the plan stops.
  r = node(['history/replay-plan.mjs', '--state', stateFile, '--archive-latest', latestFile, '--chunk-days', '0']);
  assert.notEqual(r.status, 0);
  const notDone = path.join(tmp('replay-state-'), 'state.json');
  writeFileSync(notDone, JSON.stringify({...w.state, done: false}));
  r = node(['history/replay-plan.mjs', '--state', notDone, '--archive-latest', latestFile, '--output', path.join(tmp('replay-out-'), 'o')]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^::error::The history branch is not read to its end yet/m);
  const src = tmp('replay-cli-src-');
  for (const c of planned) {
    r = node(['history/replay-emit.mjs', '--history', w.history, '--from', c.from, '--to', c.to, '--until', out.until, '--out', src]);
    assert.equal(r.status, 0, r.stderr);
  }
  assert.ok(existsSync(path.join(src, 'emit-2024-05-30.json')) && existsSync(path.join(src, 'emit-2024-06-01.json')));
  // Sealed without the dependencies (plain node), against the plan.
  r = spawnSync(process.execPath, ['history/replay-seal.mjs', '--dir', src, '--history-commit', historyCommit, '--every', '2', '--chunks', out.chunks], {cwd: ROOT, encoding: 'utf8'});
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^Sealed 4 files \\(${out.points} points from 2024-05-30 to before ${ARCHIVE_FIRST}, \\d+ items\\) from history ${historyCommit}\\.`));
  const compiled = tmp('replay-cli-compiled-');
  compile(src, compiled);
  const view = tmp('replay-cli-view-');
  const viewLatest = path.join(view, 'v1', 'latest.json');
  // The points left: all, before anything is recorded.
  const leftOut = path.join(tmp('replay-out-'), 'left');
  r = node(['history/replay-plan.mjs', '--state', stateFile, '--archive-latest', latestFile, '--view-latest', viewLatest, '--output', leftOut]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(leftOut).left, out.points);
  const summary = path.join(tmp('replay-sum-'), 's');
  const recordOut = path.join(tmp('replay-out-'), 'rec');
  r = node(['history/replay-record.mjs', '--history', w.history, '--compiled', compiled, '--archive-latest', latestFile, '--view', view, '--collector', COLLECTOR, '--summary', summary, '--output', recordOut]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(recordOut), {recorded: out.points, last: '2024-06-02T11:00:00.000Z', more: 'false', stopped: 'false', reason: ''});
  assert.match(readFileSync(summary, 'utf8'), /Recorded \d+ past points up to 2024-06-02T11:00:00.000Z; 0 left/);
  assert.equal(JSON.parse(rebuild(view, latest(view).point).bytes).replay.historyCommit, historyCommit);
  writeFileSync(leftOut, '');
  r = node(['history/replay-plan.mjs', '--state', stateFile, '--archive-latest', latestFile, '--view-latest', viewLatest, '--output', leftOut]);
  assert.equal(lines(leftOut).left, '0');
  // A missing item: the points before it are kept, the run ends with stopped=true, the error and the list.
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
  const stoppedOut = path.join(tmp('replay-out-'), 'stopped');
  const stoppedView = tmp('replay-cli-view-');
  r = node(['history/replay-record.mjs', '--history', w.history, '--compiled', lacking, '--archive-latest', latestFile, '--view', stoppedView, '--collector', COLLECTOR, '--output', stoppedOut]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^::error::2024-06-0\dT\d\d:00:00\.000Z: 1 source items are not in history-compiled%0A[a-f0-9]{64} [A-Z]{4} [A-Z]?\d{4}\/\d{2}$/m);
  assert.match(r.stderr, /Not in history-compiled \(srcHash location number\):\n[a-f0-9]{64} [A-Z]{4} /);
  const stopped = lines(stoppedOut);
  assert.equal(stopped.stopped, 'true');
  assert.equal(stopped.more, 'false');
  assert.ok(Number(stopped.recorded) > 0 && stopped.last === latest(stoppedView).buildAt);
  assert.match(stopped.reason, /^2024-06-0\dT\d\d:00:00\.000Z: 1 source items are not in history-compiled$/);
  // Refused before anything is written: the history checkout at another commit, or not read to its end.
  writeFileSync(path.join(w.history, 'note'), 'x');
  gitIn(w.history, 'add', '-A');
  gitIn(w.history, 'commit', '-qm', 'another');
  const refusedView = tmp('replay-cli-view-');
  r = node(['history/replay-record.mjs', '--history', w.history, '--compiled', compiled, '--archive-latest', latestFile, '--view', refusedView, '--collector', COLLECTOR]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, new RegExp(`^::error::history-compiled was made from history ${historyCommit}, this checkout is at [a-f0-9]{40}`, 'm'));
  writeFileSync(stateFile, JSON.stringify({...w.state, done: false}));
  r = node(['history/replay-record.mjs', '--history', w.history, '--compiled', compiled, '--archive-latest', latestFile, '--view', refusedView, '--collector', COLLECTOR]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^::error::The history branch is not read to its end yet/m);
  assert.equal(latest(refusedView), null);
});
