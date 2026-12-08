import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {gzipSync} from 'node:zlib';
import {ROOT, latest, rebuild, record} from '../archive/store.mjs';
import {siteReader} from '../archive/snapshot.mjs';
import {recordLive} from '../archive/live.mjs';
import {pointPathOf} from '../archive/format.mjs';
import {H2, T0, listFiles, sha256, tmp, world} from './archive-world.mjs';

const script = name => new URL(`../archive/${name}`, import.meta.url).pathname;
const needed = (dir, ...args) =>
  execFileSync(process.execPath, [script('needed.mjs'), ...args, dir], {encoding: 'utf8'})
    .split('\n')
    .filter(Boolean);
const copy = (from, to, rel) => {
  fs.mkdirSync(path.dirname(path.join(to, rel)), {recursive: true});
  fs.copyFileSync(path.join(from, rel), path.join(to, rel));
};

test('records made in a sparse checkout, as the workflow does, only add files', () => {
  const full = tmp();
  const w = world(11);
  const options = {maxFiles: 4, maxChain: 3};
  record(full, w.snapshot(T0), options);
  for (let i = 1; i <= 3; i++) record(full, w.step(T0 + i * H2), options);
  let sawDelta = false;
  for (let i = 4; i <= 12; i++) {
    // The checkout starts with the day indexes and latest.json only; the full
    // point a delta is based on is absent, and so are all of its files.
    const sparse = tmp();
    copy(full, sparse, `${ROOT}/latest.json`);
    for (const rel of listFiles(path.join(full, ROOT, 'index'))) copy(full, sparse, `${ROOT}/index/${rel}`);
    // Of the month indexes, only the newest point's month and the current one.
    const now = new Date(T0 + i * H2 + 600000).toISOString();
    const months = needed(sparse, '--months', '--now', now);
    assert.ok(months.length >= 1 && months.length <= 2);
    for (const p of months) if (fs.existsSync(path.join(full, p))) copy(full, sparse, p.slice(1));
    const top = JSON.parse(fs.readFileSync(path.join(full, ROOT, latest(full).point)));
    sawDelta ||= Boolean(top.delta);
    for (let round = 0; round < 3; round++) for (const p of needed(sparse)) copy(full, sparse, p.slice(1));
    assert.deepEqual(needed(sparse), []);
    if (top.delta) {
      const from = JSON.parse(fs.readFileSync(path.join(full, ROOT, top.delta.from)));
      const onlyThere = from.files.filter(f => !top.files.some(g => g.name === f.name));
      for (const f of onlyThere)
        assert.ok(!fs.existsSync(path.join(sparse, ROOT, f.name)), 'files of the full point stay out');
    }
    assert.equal(record(sparse, w.step(T0 + i * H2), options).recorded, true);
    // Back into the whole tree: new files, or the indexes that only gain rows.
    for (const rel of listFiles(sparse)) {
      const target = path.join(full, rel);
      if (fs.existsSync(target) && /^v1\/(index|months)\//.test(rel)) {
        const was = JSON.parse(fs.readFileSync(target, 'utf8')).points;
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(sparse, rel), 'utf8')).points.slice(0, was.length), was);
      } else if (fs.existsSync(target) && rel !== 'v1/latest.json')
        assert.deepEqual(fs.readFileSync(path.join(sparse, rel)), fs.readFileSync(target), `${rel} was rewritten`);
      copy(sparse, full, rel);
    }
  }
  // The month index lists every point, in order, and leads to each point file.
  const rows = JSON.parse(fs.readFileSync(path.join(full, ROOT, 'months/2026/12.json'), 'utf8')).points;
  const days = listFiles(path.join(full, ROOT, 'index')).flatMap(
    rel => JSON.parse(fs.readFileSync(path.join(full, ROOT, 'index', rel), 'utf8')).points,
  );
  assert.deepEqual(
    rows.map(([buildAt, sha]) => pointPathOf(buildAt, sha)),
    days.map(p => p.point),
  );
  assert.equal(latest(full).firstBuildAt, new Date(T0).toISOString());
  assert.ok(sawDelta, 'some runs started from a point that stores only changes');
  const points = listFiles(path.join(full, ROOT, 'points'));
  assert.equal(points.length, 13);
  for (const rel of points) rebuild(full, `points/${rel}`);
});

test('a point file or entry file is never replaced', () => {
  const dir = tmp();
  const w = world(12);
  const first = w.snapshot(T0);
  record(dir, first);
  // A leftover file with the next point's name (from an aborted run) stops the record.
  const next = w.step(T0 + H2);
  const name = `${ROOT}/points/2026/12/01/231600Z-${next.manifest.sha256.slice(0, 16)}.json`;
  fs.mkdirSync(path.dirname(path.join(dir, name)), {recursive: true});
  fs.writeFileSync(path.join(dir, name), '{}');
  assert.throws(() => record(dir, next), /EEXIST/);
  assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), '{}');
});

function fakeSite(snapshots) {
  const files = new Map(),
    asked = [];
  const publish = ({manifest, bytes}) => {
    const packed = gzipSync(bytes);
    const h = sha256(packed);
    const compressed = {
      schemaVersion: 1,
      kind: 'gzip',
      file: `snapshot-${manifest.sha256.slice(0, 16)}.gzip-${h.slice(0, 16)}.bin`,
      sha256: h,
      byteLength: packed.byteLength,
      decodedByteLength: bytes.byteLength,
    };
    files.set(compressed.file, packed);
    files.set('manifest.json', Buffer.from(JSON.stringify({schemaVersion: 1, ...manifest, compressed})));
  };
  publish(snapshots[0]);
  const fetcher = async url => {
    const name = url.replace('https://notam-watch.pages.dev/data/', '');
    asked.push(name);
    return files.has(name) ? new Response(files.get(name)) : new Response('', {status: 404});
  };
  return {read: siteReader({fetcher}), asked, publish};
}

test('record.mjs flow: records, writes the README and outputs, then fetches nothing new', async () => {
  const dir = tmp();
  const w = world(13);
  const a = w.snapshot(T0),
    b = w.step(T0 + H2);
  const site = fakeSite([a]);
  const output = path.join(tmp(), 'out'),
    summary = path.join(tmp(), 'summary');
  const quiet = () => {};
  const first = await recordLive({dir, read: site.read, output, summary, log: quiet});
  assert.equal(first.recorded, true);
  assert.match(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), /NOTAM Watch snapshot archive/);
  assert.equal(
    fs.readFileSync(output, 'utf8'),
    `recorded=true\nsha256=${a.manifest.sha256}\nbuild_at=${a.manifest.buildAt}\n`,
  );
  assert.match(fs.readFileSync(summary, 'utf8'), /^Recorded /);
  // The report says what each tab alone makes a reader fetch.
  assert.match(
    fs.readFileSync(summary, 'utf8'),
    new RegExp(
      '; the aviation tab alone 2 entry files, \\d+ bytes; ' +
        'the maritime tab alone 3 entry files, \\d+ bytes\\. New base files: ',
    ),
  );

  // Same manifest again: only the manifest is fetched, nothing is written.
  site.asked.length = 0;
  const before = listFiles(dir).map(f => [f, sha256(fs.readFileSync(path.join(dir, f)))]);
  const again = await recordLive({dir, read: site.read, output, log: quiet});
  assert.equal(again.recorded, false);
  assert.deepEqual(site.asked, ['manifest.json']);
  assert.deepEqual(
    listFiles(dir).map(f => [f, sha256(fs.readFileSync(path.join(dir, f)))]),
    before,
  );
  assert.match(fs.readFileSync(output, 'utf8'), /recorded=false\n/);

  // A newer publication is recorded; going back to the first is not fetched again.
  site.publish(b);
  assert.equal((await recordLive({dir, read: site.read, log: quiet})).recorded, true);
  site.publish(a);
  site.asked.length = 0;
  assert.equal((await recordLive({dir, read: site.read, log: quiet})).recorded, false);
  assert.deepEqual(site.asked, ['manifest.json']);
  assert.equal(latest(dir).sha256, b.manifest.sha256);
});

test('rebuild.mjs --at writes the point that was showing at that time', () => {
  const dir = tmp();
  const w = world(14);
  const snaps = [w.snapshot(T0), w.step(T0 + H2), w.step(T0 + 2 * H2)];
  for (const s of snaps) record(dir, s);
  const out = path.join(tmp(), 'snapshot.json');
  const run = (...args) =>
    execFileSync(process.execPath, [script('rebuild.mjs'), '--dir', dir, ...args], {encoding: 'utf8', stdio: 'pipe'});
  // T0 + H2 + 59 min, written in Japan time: the second point.
  const jst = new Date(T0 + H2 + 59 * 60000 + 9 * 3600000).toISOString().replace('Z', '+09:00');
  run('--at', jst, '--out', out);
  assert.equal(sha256(fs.readFileSync(out)), snaps[1].manifest.sha256);
  run('--at', new Date(T0 + 2 * H2).toISOString(), '--out', out);
  assert.equal(sha256(fs.readFileSync(out)), snaps[2].manifest.sha256);
  assert.throws(() => run('--at', new Date(T0 - 1).toISOString(), '--out', out), /no recorded point/);
  assert.match(run('--all', '--check'), /(sha256 matches[\s\S]*){3}/);
});
