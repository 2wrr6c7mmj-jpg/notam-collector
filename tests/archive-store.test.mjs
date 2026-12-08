import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {gunzipSync} from 'node:zlib';
import {execFileSync} from 'node:child_process';
import {
  BASE_TIER,
  ROOT,
  dayIndex,
  groupOf,
  latest,
  loadEntryFile,
  pointAt,
  pointBySha,
  readPoint,
  rebuild,
  record,
} from '../archive/store.mjs';
import {applyPatch, decodeRefs, diff, encodeRefs, pointRefs, resolver} from '../archive/format.mjs';

import {H2, T0, listFiles, sha256, tmp, world} from './archive-world.mjs';

test('every recorded point rebuilds byte for byte, also after many later points', () => {
  const dir = tmp();
  const w = world(7);
  const shas = [];
  const frozen = new Map(); // point and entry files must never change once written
  for (let i = 0; i < 40; i++) {
    const snap = i === 0 ? w.snapshot(T0) : w.step(T0 + i * H2);
    const result = record(dir, snap, {maxFiles: 4, deadRatio: 0.5, maxChain: 3});
    assert.equal(result.recorded, true);
    shas.push(snap.manifest.sha256);
    for (const f of listFiles(path.join(dir, ROOT))) {
      if (!/^(points|entries)\//.test(f)) continue;
      const bytes = fs.readFileSync(path.join(dir, ROOT, f));
      if (frozen.has(f)) assert.equal(sha256(bytes), frozen.get(f), `${f} was rewritten`);
      else frozen.set(f, sha256(bytes));
    }
  }
  const points = shas.map(sha => pointBySha(dir, sha));
  points.forEach((p, i) => {
    const {bytes} = rebuild(dir, p.point);
    assert.equal(sha256(bytes), shas[i]);
  });
  // Merges and base rewrites happened, and the read set stayed small.
  const lists = points.map(p => JSON.parse(fs.readFileSync(path.join(dir, ROOT, p.point))).files);
  assert.ok(
    lists.every(l => l.filter(f => f.tier !== BASE_TIER).length <= 4),
    'at most maxFiles other files',
  );
  const kinds = points.map(p => JSON.parse(fs.readFileSync(path.join(dir, ROOT, p.point))));
  assert.ok(kinds.some(p => p.delta) && kinds.some(p => p.pools), 'full points and delta points');
  for (const p of kinds.filter(p => p.delta)) {
    const from = JSON.parse(fs.readFileSync(path.join(dir, ROOT, p.delta.from)));
    assert.ok(from.pools && from.buildAt.slice(0, 10) === p.buildAt.slice(0, 10), 'delta from a full point of the day');
  }
  const entryNames = new Set(listFiles(path.join(dir, ROOT, 'entries')));
  assert.ok(
    [...entryNames].some(f => /-merged-/.test(f)),
    'files were merged',
  );
  assert.ok(
    [...entryNames].some(f => /base-aviation/.test(f) && !f.startsWith('2026/12/01/2116')),
    'base files were rewritten',
  );
  // Small changes are stored as patches.
  const lines = [...entryNames].flatMap(f =>
    gunzipSync(fs.readFileSync(path.join(dir, ROOT, 'entries', f)))
      .toString()
      .split('\n'),
  );
  assert.ok(lines.some(l => l.startsWith('~')));
  assert.ok(
    lines.some(l => l.startsWith('~{"f":""')),
    'merged chains name bases in their own file',
  );
  // Patches chain on the previous version, and the chain is cut at maxChain.
  const byName = new Map(
    [...entryNames].map(f => [
      `entries/${f}`,
      gunzipSync(fs.readFileSync(path.join(dir, ROOT, 'entries', f)))
        .toString()
        .split('\n'),
    ]),
  );
  const depthOf = (file, line) => {
    if (!line.startsWith('~')) return 0;
    const {f, l} = JSON.parse(line.slice(1));
    const base = f === '' ? file : f;
    return 1 + depthOf(base, byName.get(base)[l]);
  };
  const depths = [...byName].flatMap(([file, ls]) => ls.filter(l => l.startsWith('~')).map(l => depthOf(file, l)));
  assert.ok(Math.max(...depths) === 3, `chains up to maxChain, got ${Math.max(...depths)}`);
});

test('a snapshot already recorded writes nothing', () => {
  const dir = tmp();
  const w = world(3);
  const snap = w.snapshot(T0);
  assert.equal(record(dir, snap).recorded, true);
  const before = listFiles(dir).map(f => [f, sha256(fs.readFileSync(path.join(dir, f)))]);
  const again = record(dir, snap);
  assert.equal(again.recorded, false);
  assert.deepEqual(
    listFiles(dir).map(f => [f, sha256(fs.readFileSync(path.join(dir, f)))]),
    before,
  );
});

test('a snapshot built before the newest point is left out, and one recorded earlier is not recorded again', () => {
  const dir = tmp();
  const w = world(4);
  const first = w.snapshot(T0 + H2);
  record(dir, first);
  const before = listFiles(dir);
  assert.deepEqual(record(dir, w.snapshot(T0)), {
    recorded: false,
    older: true,
    sha256: w.snapshot(T0).manifest.sha256,
    buildAt: new Date(T0).toISOString(),
  });
  record(dir, w.step(T0 + 30 * H2)); // another day
  assert.equal(record(dir, first).recorded, false); // the site went back to a build already recorded
  assert.equal(listFiles(dir).length > before.length, true);
});

test('bytes that do not match the manifest are refused', () => {
  const dir = tmp();
  const snap = world(5).snapshot(T0);
  assert.throws(() => record(dir, {...snap, bytes: Buffer.concat([snap.bytes, Buffer.from(' ')])}), /do not match/);
});

test('a snapshot in another form is kept whole, and recording carries on after it', () => {
  const dir = tmp();
  const w = world(6);
  record(dir, w.snapshot(T0));
  const odd = Buffer.from('{\n  "schemaVersion": 1,\n  "buildAt": "2026-12-01T23:16:00.000Z"\n}\n');
  const oddManifest = {sha256: sha256(odd), buildAt: '2026-12-01T23:16:00.000Z', file: 'x'};
  assert.equal(record(dir, {manifest: oddManifest, bytes: odd}).recorded, true);
  assert.deepEqual(rebuild(dir, latest(dir).point).bytes, odd);
  const after = w.step(T0 + 2 * H2);
  record(dir, after);
  assert.equal(sha256(rebuild(dir, latest(dir).point).bytes), after.manifest.sha256);
});

test('points are found by time and by hash', () => {
  const dir = tmp();
  const w = world(8);
  const a = w.snapshot(T0),
    b = w.step(T0 + H2),
    c = w.step(T0 + 2 * H2);
  for (const s of [a, b, c]) record(dir, s);
  assert.equal(pointAt(dir, new Date(T0 + H2 + 60_000).toISOString()).sha256, b.manifest.sha256);
  assert.equal(pointAt(dir, new Date(T0 - 1).toISOString()), null);
  assert.equal(pointBySha(dir, a.manifest.sha256).buildAt, a.manifest.buildAt);
  assert.equal(dayIndex(dir, a.manifest.buildAt).length, 2); // 21:16 and 23:16 on 1 December
});

test('patches and refs round-trip', () => {
  const a = {k: 1, list: [1, 2, {x: 1}], o: {y: 'long text '.repeat(10), z: 2}, gone: true};
  const b = {list: [1, 3, {x: 2}], k: 1, o: {y: 'long text '.repeat(10), z: 3}, added: null};
  const p = JSON.parse(JSON.stringify(diff(a, b)));
  assert.equal(JSON.stringify(applyPatch(a, p)), JSON.stringify(b));
  for (const [x, y] of [
    [[1], [1, 2]],
    [
      [1, 2, 3],
      [1, 3],
    ],
    [[], [{q: 1}]],
    [
      [1, 2],
      [3, 4, 5],
    ],
  ]) {
    const q = JSON.parse(JSON.stringify(diff(x, y)));
    assert.deepEqual(applyPatch(x, q), y);
  }
  assert.equal(diff(1, 2), null);
  assert.equal(diff([1], {a: 1}), null);
  const refs = [0, 5, 0, 6, 0, 7, 1, 0, 0, 2, 2, 9, 2, 10];
  const runs = encodeRefs(refs);
  assert.deepEqual(runs, [0, 5, 3, 1, 0, 1, 0, -6, 1, 2, 9, 2]);
  assert.deepEqual(decodeRefs(runs), refs);
});

test('needed.mjs lists the files the next record reads that are not checked out', () => {
  const dir = tmp();
  const w = world(9);
  record(dir, w.snapshot(T0));
  for (let i = 1; i < 6; i++) record(dir, w.step(T0 + i * H2), {maxChain: 2});
  const top = latest(dir);
  const point = JSON.parse(fs.readFileSync(path.join(dir, ROOT, top.point)));
  const expected = [top.point, ...(point.delta ? [point.delta.from] : []), ...point.files.map(f => f.name)];
  const run = () =>
    execFileSync(process.execPath, [new URL('../archive/needed.mjs', import.meta.url).pathname, dir], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean)
      .sort();
  assert.deepEqual(run(), []);
  // A sparse checkout starts with the indexes and latest.json only.
  for (const rel of expected) fs.rmSync(path.join(dir, ROOT, rel), {force: true});
  assert.deepEqual(run(), [`/${ROOT}/${top.point}`]);
  fs.writeFileSync(path.join(dir, ROOT, top.point), JSON.stringify(point));
  assert.deepEqual(
    run(),
    expected
      .slice(1)
      .map(rel => `/${ROOT}/${rel}`)
      .sort(),
  );
});

// What a reader of one group fetches at a point: every entry file holding
// one of the group's lines or the base of one of its patches.
function groupRead(dir, pointPath, group) {
  const point = readPoint(dir, pointPath);
  const files = point.files.map(f => loadEntryFile(dir, f));
  const pools = pointRefs(point, point.delta ? readPoint(dir, point.delta.from) : null);
  const used = new Set();
  const mark = (fi, li) => {
    const line = files[fi].lines[li];
    used.add(fi);
    if (!line.startsWith('~')) return;
    const {f, l} = JSON.parse(line.slice(1));
    mark(f === '' ? fi : point.files.findIndex(x => x.name === f), l);
  };
  const lines = new Map(); // element text -> "file name:line", for this group's elements
  const resolve = resolver(files);
  for (const {path: poolPath, flat} of pools) {
    if (groupOf(poolPath) !== group) continue;
    for (let i = 0; i < flat.length; i += 2) {
      mark(flat[i], flat[i + 1]);
      lines.set(resolve(flat[i], flat[i + 1]), `${point.files[flat[i]].name}:${flat[i + 1]}`);
    }
  }
  const mine = point.files.filter((_, fi) => used.has(fi));
  return {
    bytes: mine.reduce((n, f) => n + f.bytes, 0),
    base: mine.find(f => f.tier === BASE_TIER && f.group === group)?.bytes ?? 0,
    names: mine.map(f => f.name),
    lines,
  };
}

test('what one group makes a reader fetch stays within readFactor times its base file', () => {
  const options = {maxFiles: 6, readFactor: 2, readFloor: 0};
  const run = opts => {
    const dir = tmp();
    const w = world(21);
    const out = [];
    for (let i = 0; i < 60; i++) {
      const result = record(dir, i === 0 ? w.snapshot(T0) : w.step(T0 + i * H2), opts);
      out.push({result, aviation: groupRead(dir, result.point, 'aviation'), dir});
    }
    return out;
  };
  const points = run(options);
  for (const {result, aviation} of points) {
    assert.ok(
      aviation.bytes <= 2 * aviation.base,
      `${result.buildAt}: aviation reads ${aviation.bytes} bytes, its base is ${aviation.base}`,
    );
    rebuild(points[0].dir, result.point);
  }
  // The aviation base was rewritten on its own, several times, and other groups were left alone then.
  const alone = points.filter(
    p => p.result.rebasedGroups.includes('aviation') && !p.result.rebasedGroups.includes('maritime'),
  );
  assert.ok(alone.length >= 3, `aviation base rewritten alone ${alone.length} times`);
  // The frame and the source listings are rewritten with it: right after, the aviation tab needs two files.
  for (const p of alone) {
    assert.ok(p.result.rebasedGroups.includes('meta'));
    assert.equal(p.result.tabs.aviation.files, 2);
    const meta = readPoint(p.dir, p.result.point).files.find(f => f.group === 'meta');
    assert.equal(p.result.tabs.aviation.bytes, p.aviation.bytes + meta.bytes);
  }
  // The report counts each tab's files.
  const last = points.at(-1).result;
  assert.ok(last.tabs.maritime.files >= 2 && last.tabs.maritime.bytes > 0);
  // Without the limit the same world goes past it (the limit is what holds it).
  const loose = run({...options, readFactor: Infinity});
  assert.ok(loose.some(p => p.aviation.bytes > 2 * p.aviation.base));
  assert.ok(loose.every(p => p.result.rebasedGroups.length === 0 || p.result.rebasedGroups.length === 4));
});

test('after one group gets a new base file, its unchanged elements stay on that file', () => {
  const dir = tmp();
  const w = world(22);
  const options = {maxFiles: 6, readFactor: 2, readFloor: 0};
  let before = null,
    checked = 0;
  for (let i = 0; i < 60; i++) {
    const result = record(dir, i === 0 ? w.snapshot(T0) : w.step(T0 + i * H2), options);
    const now = groupRead(dir, result.point, 'aviation');
    if (before?.alone && !result.rebased) {
      // The point after aviation alone was rewritten: only its newest file may join the base.
      const older = now.names.filter(n => n < before.baseName);
      assert.deepEqual(older, [], 'no file older than the new base is read again');
      for (const [text, where] of now.lines) if (before.lines.has(text)) assert.equal(where, before.lines.get(text));
      checked++;
    }
    const alone = result.rebasedGroups.includes('aviation') && !result.rebasedGroups.includes('maritime');
    before = {alone, lines: now.lines, baseName: now.names.find(n => /base-aviation/.test(n))};
    if (alone) assert.deepEqual(now.names, [before.baseName]);
  }
  assert.ok(checked >= 3, `checked ${checked} points that follow a rewrite of the aviation base alone`);
});

test('a tree written before per-group rewrites carries on, and a small group is not rewritten at every point', () => {
  const dir = tmp();
  const w = world(23);
  const old = {readFactor: Infinity}; // how every point was written before
  record(dir, w.snapshot(T0), old);
  for (let i = 1; i < 14; i++) record(dir, w.step(T0 + i * H2), old);
  const shas = [];
  let rewrites = 0;
  for (let i = 14; i < 40; i++) {
    const snap = w.step(T0 + i * H2);
    const result = record(dir, snap); // defaults: every base file here is far below readFloor
    rewrites += result.rebased ? 1 : 0;
    shas.push(snap.manifest.sha256);
  }
  assert.ok(rewrites <= 2, `base files rewritten ${rewrites} times in 26 points`);
  for (const sha of shas) assert.equal(sha256(rebuild(dir, pointBySha(dir, sha).point).bytes), sha);
});

test('an element whose text another group also holds keeps its own group line', () => {
  // Some MSIL entries carry the same text as a maritime notice. Each must stay
  // on its own group's line, or its group's reads take in the other base file
  // and the group's base is rewritten at every point.
  const dir = tmp();
  let n = 0;
  const item = k => ({id: `${k}${n++}`, text: `${k} ${'x'.repeat(200)} ${n}`});
  const av = Array.from({length: 40}, () => item('A'));
  const mar = Array.from({length: 30}, () => item('M'));
  const rewrites = [];
  const shas = [];
  for (let i = 0; i < 12; i++) {
    av.push(item('A'));
    av.shift();
    mar[i].text += '!';
    const buildAt = new Date(T0 + i * H2).toISOString();
    const bytes = Buffer.from(
      JSON.stringify({
        buildAt,
        aviation: {items: av},
        maritime: {items: mar, sources: [{id: 's', at: i}], integration: {items: mar.slice(20)}},
        msil: {items: [{identity: 'x', t: 'y'}]},
      }),
    );
    const result = record(dir, {manifest: {sha256: sha256(bytes), buildAt, file: 'x'}, bytes}, {readFloor: 0});
    if (i) rewrites.push(...result.rebasedGroups);
    shas.push(result.sha256);
    const point = readPoint(dir, result.point);
    const pools = pointRefs(point, point.delta ? readPoint(dir, point.delta.from) : null);
    for (const {path: poolPath, flat} of pools)
      for (let k = 0; k < flat.length; k += 2) {
        const file = point.files[flat[k]];
        if (file.tier === BASE_TIER) assert.equal(file.group, groupOf(poolPath), `${poolPath} on ${file.name}`);
      }
  }
  assert.ok(!rewrites.includes('msil'), `rewritten after the first point: ${rewrites.join(', ')}`);
  for (const sha of shas) assert.equal(sha256(rebuild(dir, pointBySha(dir, sha).point).bytes), sha);
});
