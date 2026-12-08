// The small index a reader of the archive picks a point from (month indexes,
// latest.json's firstBuildAt), and what the site published beside each
// snapshot (a point's `site`, v1/site-legacy.json), checked before a reader
// trusts the tab it builds from the archive.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {
  ROOT,
  SITE_LEGACY,
  builtSections,
  checkSite,
  siteOf,
  latest,
  legacySites,
  loadEntryFile,
  monthIndex,
  readPoint,
  record,
  writeLegacy,
} from '../archive/store.mjs';
import {assembleSection, pointPathOf, rowAt} from '../archive/format.mjs';
import {H2, T0, listFiles, published, sectionOf, sha256, tmp, world} from './archive-world.mjs';

const script = name => new URL(`../archive/${name}`, import.meta.url).pathname;
const D = 24 * 3600 * 1000;

/** The same snapshot with a top-level maritimeContract, as the site writes it. */
function withContract({bytes}, profile = 'regional-31') {
  const text = Buffer.from(bytes)
    .toString('utf8')
    .replace(
      '{"schemaVersion":1,',
      `{"schemaVersion":1,"maritimeContract":{"schemaVersion":1,"profile":"${profile}"},`,
    );
  const b = Buffer.from(text);
  const hash = sha256(b);
  const buildAt = JSON.parse(text).buildAt;
  return {manifest: {sha256: hash, buildAt, file: `snapshot-${hash.slice(0, 16)}.json`}, bytes: b};
}

test('a point keeps the values the manifest published when the snapshot and the archive give the same', () => {
  const dir = tmp();
  const w = world(21);
  const options = {maxFiles: 4, maxChain: 3};
  for (let i = 0; i < 8; i++) {
    const snap = withContract(i ? w.step(T0 + i * H2) : w.snapshot(T0));
    const manifest = published(snap);
    const result = record(dir, {...snap, manifest}, options);
    const point = readPoint(dir, result.point);
    assert.deepEqual(point.site, {
      counts: manifest.counts,
      maritimeContract: {schemaVersion: 1, profile: 'regional-31'},
      sections: manifest.sections.parts.map(({name, keys, decodedSha256, decodedByteLength}) => ({
        name,
        keys,
        decodedSha256,
        decodedByteLength,
      })),
      sectionsFrom: 'manifest',
    });
    assert.deepEqual(result.siteDiffers, []);
    // A reader of one tab loads only some entry files; the tab it builds is
    // the published section, byte for byte.
    const keyframe = point.delta ? readPoint(dir, point.delta.from) : null;
    for (const name of ['aviation', 'maritime']) {
      const files = point.files.map(f => loadEntryFile(dir, f));
      for (let fi = 0; fi < files.length; fi++) {
        const kept = files[fi];
        files[fi] = {name: kept.name, lines: null};
        try {
          assembleSection(point, files, keyframe, name);
        } catch {
          files[fi] = kept;
        }
      }
      assert.equal(files.filter(f => f.lines).length, result.tabs[name].files, `${name}: files a reader loads`);
      const text = assembleSection(point, files, keyframe, name);
      assert.equal(text, sectionOf(snap.bytes, name).toString('utf8'));
      assert.equal(sha256(Buffer.from(text)), point.site.sections.find(s => s.name === name).decodedSha256);
    }
  }
});

test('a value that differs from the snapshot keeps no site, and the record goes on', () => {
  const w = world(22);
  const cases = [
    m => (m.counts.aviation += 1),
    m => (m.maritimeContract = {schemaVersion: 1, profile: 'regional-30'}),
    m => (m.sections.parts[1].decodedSha256 = 'f'.repeat(64)),
    m => (m.sections.parts[0].decodedByteLength -= 1),
    m => (m.sections.parts[0].keys = ['aviation', 'aviationHistory']),
  ];
  cases.forEach((change, i) => {
    const dir = tmp();
    const snap = withContract(w.step(T0 + i * H2));
    const manifest = published(snap);
    change(manifest);
    const result = record(dir, {...snap, manifest});
    assert.equal(result.recorded, true);
    assert.equal(result.site, null);
    assert.equal(result.siteDiffers.length, 1);
    assert.equal(readPoint(dir, result.point).site, undefined);
  });
});

test('a manifest without sections: the point keeps the sections of its snapshot, marked as such', () => {
  // An older build, or one where the site could not make the sections. A
  // reader must still have something to check the tab against, and the
  // point cannot be written again later.
  const dir = tmp();
  const w = world(28);
  const snap = withContract(w.snapshot(T0));
  const full = published(snap);
  const result = record(dir, {...snap, manifest: published(snap, {sections: false})});
  const site = readPoint(dir, result.point).site;
  assert.deepEqual(Object.keys(site), ['counts', 'maritimeContract', 'sections', 'sectionsFrom']);
  assert.equal(site.sectionsFrom, 'snapshot');
  assert.deepEqual(
    site.sections.map(s => [s.name, s.keys, s.decodedSha256, s.decodedByteLength]),
    full.sections.parts.map(s => [s.name, s.keys, s.decodedSha256, s.decodedByteLength]),
  );
  // A manifest with none of these values: the sections alone.
  const bare = w.step(T0 + H2);
  const alone = readPoint(dir, record(dir, bare).point).site;
  assert.deepEqual(Object.keys(alone), ['sections', 'sectionsFrom']);
  assert.equal(alone.sections[0].decodedSha256, sha256(sectionOf(bare.bytes, 'aviation')));
  // Such points are not written again into site-legacy.json.
  assert.deepEqual(legacySites(dir), []);
});

test('checkSite keeps no sections the archive does not build the same', () => {
  const w = world(29);
  const snap = withContract(w.snapshot(T0));
  const facts = siteOf(snap.bytes.toString('utf8'));
  const off = facts.sections.map((s, i) => (i ? s : {...s, decodedSha256: '0'.repeat(64)}));
  for (const manifest of [published(snap), published(snap, {sections: false})]) {
    assert.ok(checkSite(manifest, facts, facts.sections).site.sections);
    const {site, differs} = checkSite(manifest, facts, off);
    assert.equal(site, null);
    assert.deepEqual(differs, ['sections built from the archive']);
  }
  // Published sections are not kept unchecked.
  assert.deepEqual(checkSite(published(snap), facts, null), {site: null, differs: ['sections built from the archive']});
  assert.equal(checkSite(published(snap, {sections: false}), facts, null).site.sections, undefined);
});

test('a snapshot whose values cannot be computed is still recorded, without site', () => {
  const dir = tmp();
  const bytes = Buffer.from('{"schemaVersion":1,"buildAt":"2026-12-01T21:16:00.000Z","aviation":');
  const hash = sha256(bytes);
  const manifest = {sha256: hash, buildAt: '2026-12-01T21:16:00.000Z', file: `snapshot-${hash.slice(0, 16)}.json`};
  const result = record(dir, {manifest: {...manifest, counts: {aviation: 0, maritime: 0}}, bytes});
  assert.equal(result.recorded, true);
  assert.equal(result.site, null);
  assert.match(result.siteDiffers[0], /^not computed: /);
  assert.equal(readPoint(dir, result.point).site, undefined);
});

test('the month indexes list every point once, in order, across a month and a sparse checkout', () => {
  const full = tmp();
  const w = world(23);
  const start = Date.parse('2026-12-30T21:14:00Z');
  const times = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 20, 21].map(n => start + n * H2);
  const copy = (from, to, rel) => {
    fs.mkdirSync(path.dirname(path.join(to, rel)), {recursive: true});
    fs.copyFileSync(path.join(from, rel), path.join(to, rel));
  };
  const needed = (dir, ...args) =>
    execFileSync(process.execPath, [script('needed.mjs'), ...args, dir], {encoding: 'utf8'})
      .split('\n')
      .filter(Boolean);
  times.forEach((t, i) => {
    const snap = i ? w.step(t) : w.snapshot(t);
    if (i < 3) return void record(full, snap);
    // As the workflow checks out: day indexes, latest.json, the files of the
    // newest point, and two month indexes only.
    const sparse = tmp();
    copy(full, sparse, `${ROOT}/latest.json`);
    for (const rel of listFiles(path.join(full, ROOT, 'index'))) copy(full, sparse, `${ROOT}/index/${rel}`);
    for (let round = 0; round < 3; round++) for (const p of needed(sparse)) copy(full, sparse, p.slice(1));
    const months = needed(sparse, '--months', '--now', new Date(t + 600000).toISOString());
    for (const p of months) if (fs.existsSync(path.join(full, p))) copy(full, sparse, p.slice(1));
    assert.equal(fs.existsSync(path.join(sparse, ROOT, 'months/2026/11.json')), false);
    record(sparse, snap);
    for (const rel of listFiles(sparse)) {
      if (rel.startsWith('v1/months/') && fs.existsSync(path.join(full, rel))) {
        const was = JSON.parse(fs.readFileSync(path.join(full, rel), 'utf8')).points;
        const now = JSON.parse(fs.readFileSync(path.join(sparse, rel), 'utf8')).points;
        assert.deepEqual(now.slice(0, was.length), was, `${rel}: rows only added`);
        assert.equal(
          now.length - was.length,
          rel === `v1/${'months/' + new Date(t).toISOString().slice(0, 7).replace('-', '/')}.json` ? 1 : 0,
        );
      }
      copy(sparse, full, rel);
    }
  });
  const dec = monthIndex(full, '2026-12-01T00:00:00Z'),
    jan = monthIndex(full, '2027-01-01T00:00:00Z');
  assert.equal(dec.length + jan.length, times.length);
  assert.ok(dec.every(r => r[0] < '2027') && jan.every(r => r[0] >= '2027'));
  // One row per line, so that a row is added without touching the others.
  const text = fs.readFileSync(path.join(full, ROOT, 'months/2027/01.json'), 'utf8');
  assert.equal(text.split('\n').length, jan.length + 3);
  for (const [buildAt, sha] of [...dec, ...jan])
    assert.equal(readPoint(full, pointPathOf(buildAt, sha)).buildAt, buildAt);
  // Picking the point showing at a time, from the month index alone.
  assert.equal(rowAt(jan, Date.parse(jan[0][0]) - 1), null);
  assert.deepEqual(rowAt(jan, Date.parse(jan[0][0])), jan[0]);
  assert.deepEqual(rowAt(jan, Date.parse(jan.at(-1)[0]) + D), jan.at(-1));
  assert.deepEqual(rowAt(dec, Date.parse(dec[2][0]) + H2 - 1), dec[2]);
  assert.equal(latest(full).firstBuildAt, new Date(start).toISOString());
});

test('a tree recorded before the month indexes gets them from its day indexes at the next record', () => {
  const dir = tmp();
  const w = world(24);
  for (let i = 0; i < 5; i++) record(dir, i ? w.step(T0 + i * H2) : w.snapshot(T0));
  // As the archive branch was: no months, no firstBuildAt.
  fs.rmSync(path.join(dir, ROOT, 'months'), {recursive: true});
  const top = latest(dir);
  delete top.firstBuildAt;
  fs.writeFileSync(path.join(dir, ROOT, 'latest.json'), JSON.stringify(top));
  record(dir, w.step(T0 + 5 * H2));
  const rows = monthIndex(dir, new Date(T0).toISOString());
  assert.equal(rows.length, 6);
  assert.equal(rows[0][0], new Date(T0).toISOString());
  assert.equal(latest(dir).firstBuildAt, new Date(T0).toISOString());
  // A month index that has a row a day index lacks keeps it; only later points are added.
  record(dir, w.step(T0 + 6 * H2));
  assert.deepEqual(monthIndex(dir, new Date(T0).toISOString()).slice(0, 6), rows);
});

test('site-legacy.json: written once, for the points without site, and old readers still read the tree', () => {
  const dir = tmp();
  const w = world(25);
  const snaps = [];
  for (let i = 0; i < 6; i++) {
    const snap = withContract(i ? w.step(T0 + i * H2) : w.snapshot(T0));
    snaps.push(snap);
    // The first four as recorded before points kept site (their point files
    // as the earlier code wrote them); the rest with it.
    const result = record(dir, i < 4 ? snap : {...snap, manifest: published(snap)}, {maxFiles: 4, maxChain: 3});
    if (i < 4) {
      const file = path.join(dir, ROOT, result.point);
      const {site, ...point} = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(site.sectionsFrom, 'snapshot');
      fs.writeFileSync(file, JSON.stringify(point) + '\n');
    }
  }
  const one = published(snaps[2]);
  const rows = legacySites(dir, new Map([[one.sha256, one]]));
  assert.deepEqual(
    rows.map(r => [r.sha256, r.from]),
    snaps.slice(0, 4).map((s, i) => [s.manifest.sha256, i === 2 ? 'manifest' : 'snapshot']),
  );
  for (const [i, row] of rows.entries()) {
    const m = published(snaps[i]);
    assert.equal(row.site.sectionsFrom, row.from);
    assert.deepEqual(row.site.counts, m.counts);
    assert.deepEqual(row.site.maritimeContract, {schemaVersion: 1, profile: 'regional-31'});
    assert.deepEqual(
      row.site.sections.map(s => [s.name, s.keys, s.decodedSha256, s.decodedByteLength]),
      m.sections.parts.map(s => [s.name, s.keys, s.decodedSha256, s.decodedByteLength]),
    );
  }
  // A published manifest that disagrees stops it.
  const wrong = published(snaps[1]);
  wrong.sections.parts[0].decodedSha256 = '0'.repeat(64);
  assert.throws(() => legacySites(dir, new Map([[wrong.sha256, wrong]])), /published manifest differs/);
  // Tabs built from the archive that differ from the snapshot stop it.
  const askew = (point, files, keyframe) =>
    builtSections(point, files, keyframe).map(s => ({...s, decodedByteLength: s.decodedByteLength + 1}));
  assert.throws(() => legacySites(dir, new Map(), () => {}, {build: askew}), /differ from the snapshot/);

  const text = writeLegacy(dir, rows);
  assert.equal(text.split('\n').length, rows.length + 3);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, ROOT, SITE_LEGACY), 'utf8')).points, rows);
  assert.throws(() => writeLegacy(dir, rows), /EEXIST/);
  assert.throws(
    () => execFileSync(process.execPath, [script('site-legacy.mjs'), '--dir', dir], {encoding: 'utf8', stdio: 'pipe'}),
    /exists already/,
  );
});

test('the old readers ignore the new files', () => {
  // rebuild.mjs --all and pointBySha read v1/index/**.json only.
  const dir = tmp();
  const w = world(26);
  for (let i = 0; i < 3; i++) record(dir, i ? w.step(T0 + i * H2) : w.snapshot(T0));
  writeLegacy(dir, legacySites(dir));
  assert.ok(fs.existsSync(path.join(dir, ROOT, 'months/2026/12.json')));
  const out = execFileSync(process.execPath, [script('rebuild.mjs'), '--dir', dir, '--all', '--check'], {
    encoding: 'utf8',
  });
  assert.equal(out.match(/sha256 matches/g).length, 3);
  assert.equal(
    listFiles(path.join(dir, ROOT, 'index')).every(f => /^\d{4}\/\d{2}\/\d{2}\.json$/.test(f)),
    true,
  );
});

test('the commit checks of archive.yml: indexes only gain rows, other files are only added', () => {
  const yml = fs.readFileSync(new URL('../.github/workflows/archive.yml', import.meta.url), 'utf8');
  const program = yml.match(/awk '\n([\s\S]*?)'\)/)[1];
  const dir = tmp();
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', dir, ...args], {
      encoding: 'utf8',
    });
  const refused = () =>
    execFileSync('awk', [program], {input: git('diff', '--cached', '--name-status', '--no-renames'), encoding: 'utf8'});
  const check = () => {
    try {
      execFileSync(process.execPath, [script('append-check.mjs'), dir], {encoding: 'utf8', stdio: 'pipe'});
      return 'ok';
    } catch (error) {
      return error.stdout;
    }
  };
  const w = world(27);
  git('init', '-q', '-b', 'archive');
  for (let i = 0; i < 3; i++) record(dir, i ? w.step(T0 + i * H2) : w.snapshot(T0));
  git('add', '-A');
  assert.equal(check(), 'ok');
  git('commit', '-q', '-m', 'start');
  writeLegacy(dir, legacySites(dir));
  git('add', '-A');
  assert.equal(refused(), '');
  git('commit', '-q', '-m', 'legacy');

  record(dir, w.step(T0 + 3 * H2));
  git('add', '-A');
  assert.equal(refused(), '');
  assert.equal(check(), 'ok');

  const month = path.join(dir, ROOT, 'months/2026/12.json');
  const good = fs.readFileSync(month, 'utf8');
  // A row that changed.
  fs.writeFileSync(month, good.replace(/"[a-f0-9]{16}"/, '"0000000000000000"'));
  git('add', '-A');
  assert.match(check(), /rows it had were changed or removed/);
  // The month index left as it was (not checked out, or not written).
  git('checkout', 'HEAD', '--', `${ROOT}/months/2026/12.json`);
  assert.match(check(), /newest point is not its last row/);
  fs.writeFileSync(month, good);
  git('add', '-A');
  assert.equal(check(), 'ok');
  // A day index whose rows were changed.
  const day = path.join(dir, ROOT, 'index/2026/12/01.json');
  const dayText = fs.readFileSync(day, 'utf8');
  fs.writeFileSync(day, JSON.stringify({points: JSON.parse(dayText).points.slice(1)}));
  git('add', '-A');
  assert.match(check(), /index\/2026\/12\/01\.json: rows it had were changed or removed/);
  fs.writeFileSync(day, dayText);
  // firstBuildAt moved.
  const latestFile = path.join(dir, ROOT, 'latest.json');
  const latestText = fs.readFileSync(latestFile, 'utf8');
  const top = latest(dir);
  fs.writeFileSync(latestFile, JSON.stringify({...top, firstBuildAt: top.buildAt}));
  git('add', '-A');
  assert.match(check(), /firstBuildAt changed/);
  fs.writeFileSync(latestFile, latestText);
  git('add', '-A');
  assert.equal(check(), 'ok');
  // site-legacy.json, a point, and any other file under v1/index/ are never rewritten.
  for (const rel of [`${ROOT}/${SITE_LEGACY}`, `${ROOT}/index/2026/12/notes.json`, `${ROOT}/index/2026/12.json`]) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
    fs.writeFileSync(path.join(dir, rel), '{}');
    git('add', '-A');
    git('commit', '-q', '-m', 'x');
    fs.writeFileSync(path.join(dir, rel), '{"points":[]}');
    git('add', '-A');
    assert.match(refused(), new RegExp(`^M\\t${rel.replace(/[./]/g, '\\$&')}$`, 'm'), rel);
    git('reset', '-q', '--hard', 'HEAD~1');
  }
});
