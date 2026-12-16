// The similar-warnings index (README "Similar past warnings"): rows, cells,
// copies, and the files written into the `similar` branch.
import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync, gunzipSync} from 'node:zlib';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {
  geometryOf, bboxOf, layersOf, cellsOf, eField, aviationRow, maritimeRow, navwarnRow,
  dedupe, partition, monthStart, rowKey, MAX_POINTS,
} from '../history/similar.mjs';
import {writeIndex, compiledRows, navwarnRows} from '../history/similar-build.mjs';

const T = s => Date.parse(s);
const S = s => T(s) / 1000;
const tmp = p => mkdtempSync(path.join(tmpdir(), p));
const readGz = file => JSON.parse(gunzipSync(readFileSync(file)).toString('utf8'));
const square = (lat, lon, d = 0.5) => ({kind: 'polygon', points: [[lat, lon], [lat, lon + d], [lat + d, lon + d], [lat + d, lon]]});

const notam = (over = {}) => ({
  id: 'A1234/26',
  location: 'ZSHA',
  issued: T('2026-03-01T02:00:00Z'),
  start: T('2026-03-02T00:00:00Z'),
  end: T('2026-03-05T00:00:00Z'),
  purpose: 'firing',
  text: 'A1234/26 NOTAMN\nQ) ZSHA/QRDCA/IV/BO/W/000/999/3100N12230E005\nA) ZSHA B) 2603020000 C) 2603050000\nE) A TEMPORARY DANGER AREA ESTABLISHED BOUNDED BY 3100N12230E-3100N12300E-3030N12300E. LIVE FIRING.\nF) SFC G) UNL',
  detail: {title: '射撃の危険区域'},
  shapes: [square(30.5, 122.5)],
  ...over,
});

test('geometry rounds, skips Q-line centres and bad points, thins long rings', () => {
  const g = geometryOf([
    {kind: 'point', points: [[31, 121]], approx: true},
    {kind: 'polygon', points: [[30.12345, 122.98765], [30.5, 123], [31, 122.5]]},
    {kind: 'circle', points: [[25, 120]], radius: 9260.4},
    {kind: 'line', points: [[20, 110], [999, 111]]},
    {kind: 'polygon', points: Array.from({length: 100}, (_, i) => [10 + i / 100, 115])},
  ]);
  assert.deepEqual(g[0], ['P', 30.123, 122.988, 30.5, 123, 31, 122.5]);
  assert.deepEqual(g[1], ['C', 25, 120, 9260]);
  assert.equal(g.length, 3);
  assert.ok((g[2].length - 1) / 2 <= MAX_POINTS + 1);
  assert.deepEqual(g[2].slice(-2), [10.99, 115]);
});

test('bbox counts circle radii and refuses areas across 180 degrees', () => {
  const [s, w, n, e] = bboxOf([['C', 0, 100, 111320]]);
  assert.deepEqual([s, w, n, e], [-1, 99, 1, 101]);
  assert.equal(bboxOf([['P', 0, -179, 1, 179]]), null);
});

test('layers by size: small areas fine, mid both, large wide, whole regions none', () => {
  assert.deepEqual(layersOf([30, 120, 31, 121]), ['fine']);
  assert.deepEqual(layersOf([30, 120, 32, 122]), ['fine', 'wide']);
  assert.deepEqual(layersOf([20, 110, 30, 120]), ['wide']);
  assert.deepEqual(layersOf([0, 100, 30, 130]), []);
});

test('cells cover the box, south-west corners, negative degrees floored', () => {
  assert.deepEqual(cellsOf([30.5, 122.5, 31.2, 123.1], 1), ['30_122', '30_123', '31_122', '31_123']);
  assert.deepEqual(cellsOf([-0.5, -0.5, 0.5, 0.5], 5), ['-5_-5', '-5_0', '0_-5', '0_0']);
  assert.deepEqual(cellsOf([30.5, 122.5, 31, 123], 1), ['30_122'], 'touching the next cell at its edge only');
  assert.deepEqual(cellsOf([31, 123, 31, 123], 1), ['31_123'], 'a point on a corner');
});

test('E field is the text between E) and F)/G), cut short', () => {
  assert.equal(eField(notam().text), 'A TEMPORARY DANGER AREA ESTABLISHED BOUNDED BY 3100N12230E-3100N12300E-3030N12300E. LIVE FIRING.');
  assert.equal(eField('nothing'), '');
});

test('aviation rows keep number, Q code, replaced number and area; leave out other, cancelled and NOTAMC', () => {
  const r = aviationRow(notam({text: notam().text.replace('A1234/26 NOTAMN', 'A1234/26 NOTAMR A1000/26')}));
  assert.equal(r.i, 'A1234/26');
  assert.equal(r.l, 'ZSHA');
  assert.equal(r.a, S('2026-03-01T02:00:00Z'));
  assert.equal(r.q, 'RDCA');
  assert.equal(r.r, 'A1000/26');
  assert.equal(r.p, 'firing');
  assert.equal(r.t, '射撃の危険区域');
  assert.deepEqual(r.bb, [30.5, 122.5, 31, 123]);
  assert.equal(aviationRow(notam({purpose: 'other'})), null);
  assert.equal(aviationRow(notam({cancelled: true})), null);
  assert.equal(aviationRow(notam({text: 'A1235/26 NOTAMC A1234/26'})), null);
  assert.equal(aviationRow(notam({shapes: [{kind: 'point', points: [[31, 121]], approx: true}]})), null);
  assert.equal(aviationRow(notam({permanent: true})).e, null);
});

test('maritime rows without a publication time are dated by first sighting', () => {
  const item = {id: '台灣 1', sourceId: 'tw-navy', sourceCountry: 'TW', start: T('2027-02-01T00:00:00Z'), end: T('2027-02-03T00:00:00Z'), title: '射擊通報', text: '實彈射擊', purpose: 'firing', sourceUrl: 'https://example.org/n/1', shapes: [square(22, 120)]};
  assert.equal(maritimeRow(item, T('2026-12-05T00:00:00Z')).a, S('2026-12-05T00:00:00Z'));
  assert.equal(maritimeRow(item).a, S('2027-02-01T00:00:00Z'));
  assert.equal(maritimeRow({...item, issued: T('2026-11-30T00:00:00Z')}, T('2026-12-05T00:00:00Z')).a, S('2026-11-30T00:00:00Z'));
  assert.equal(maritimeRow({...item, sourceUrl: 'javascript:alert(1)'}).u, '');
  assert.equal(maritimeRow({...item, purpose: 'drone'}).p, 'other');
});

test('China MSA rows read the area from the article and the number from the title', () => {
  const raw = {
    status: 'read', kind: 'notice', bureau: '上海海事局', url: 'https://www.msa.gov.cn/x/1.html',
    title: '实弹射击 — 沪航警123/26', publication: {date: '2026-03-01'},
    text: '2026年3月2日0800时至1700时，在以下各点连线范围内进行实弹射击，禁止驶入：30-30.00N 122-30.00E、30-30.00N 123-00.00E、31-00.00N 123-00.00E、31-00.00N 122-30.00E。',
  };
  const r = navwarnRow(raw);
  assert.equal(r.i, '沪航警123/26');
  assert.equal(r.c, 'CN');
  assert.equal(r.a, S('2026-02-28T16:00:00Z'));
  assert.equal(r.p, 'firing');
  assert.ok(r.g.length);
  assert.equal(navwarnRow({...raw, status: 'gone'}), null);
  assert.equal(navwarnRow({...raw, text: '无坐标'}), null);
});

test('dedupe keeps the first row of a warning and drops English copies of a Chinese warning', () => {
  const base = {c: 'CN', l: '上海海事局', bb: [30.5, 122.5, 31, 123], g: [['P', 30.5, 122.5]]};
  const zh = {...base, i: '沪航警123/26', a: S('2026-03-01T00:00:00Z')};
  const en = {...base, i: 'SH28/26', a: S('2026-03-02T00:00:00Z')};
  const enFar = {...base, i: 'SH29/26', a: S('2026-03-10T00:00:00Z')};
  const enElse = {...base, i: 'SH30/26', a: S('2026-03-01T00:00:00Z'), bb: [20, 110, 21, 111]};
  const dup = {...zh, t: 'older form'};
  const out = dedupe('maritime', [zh, dup, en, enFar, enElse]);
  assert.deepEqual(out.map(r => r.i), ['沪航警123/26', 'SH29/26', 'SH30/26']);
  assert.equal(out[0].t, undefined);
  const av = [{l: 'ZSHA', i: 'A1/26', a: 2}, {l: 'ZSHA', i: 'A1/26', a: 1}, {l: 'RJJJ', i: 'A1/26', a: 1}];
  assert.equal(dedupe('aviation', av).length, 2);
  assert.equal(rowKey('aviation', av[0]), 'ZSHA|A1/26');
});

test('partition puts rows before the month in cells by layer, later rows in live, newest first', () => {
  const frozen = monthStart(T('2026-12-12T09:00:00Z')) / 1000;
  assert.equal(frozen, S('2026-12-01T00:00:00Z'));
  const small = {l: 'X', i: '1', a: S('2026-11-01T00:00:00Z'), bb: [30.2, 122.2, 30.8, 122.8]};
  const small2 = {l: 'X', i: '2', a: S('2026-11-05T00:00:00Z'), bb: [30.2, 122.2, 30.8, 122.8]};
  const mid = {l: 'X', i: '3', a: S('2026-10-01T00:00:00Z'), bb: [30.5, 122.5, 32.5, 124.5]};
  const now = {l: 'X', i: '4', a: S('2026-12-03T00:00:00Z'), bb: [30.2, 122.2, 30.8, 122.8]};
  const {cells, live} = partition('aviation', [small, mid, now, small2], frozen);
  assert.deepEqual([...live.keys()], ['fine/30_122']);
  assert.deepEqual(live.get('fine/30_122').map(r => r.i), ['4']);
  assert.deepEqual(cells.get('fine/30_122').map(r => r.i), ['2', '1', '3']);
  assert.deepEqual(cells.get('wide/30_120').map(r => r.i), ['3']);
  assert.ok(!cells.has('wide/30_120') || !cells.get('wide/30_120').some(r => r.i === '1'));
});

test('writeIndex writes cells, live and manifest, drops cells that emptied, and repeats byte for byte', () => {
  const out = tmp('similar-out-');
  const now = T('2026-12-12T09:00:00Z');
  const rows = {
    aviation: [aviationRow(notam()), aviationRow(notam({id: 'A2000/26', issued: T('2026-12-02T00:00:00Z')}))],
    maritime: [maritimeRow({id: 'n1', sourceId: 'tw', sourceCountry: 'TW', issued: T('2026-05-01T00:00:00Z'), title: 't', text: 'x', shapes: [square(22, 120)]})],
  };
  const m = writeIndex(out, rows, {now, sources: {compiled: {items: 2}}});
  assert.equal(m.schema, 'notam-similar-1');
  assert.equal(m.frozenBefore, '2026-12-01T00:00:00.000Z');
  assert.equal(m.domains.aviation.rows, 2);
  assert.equal(m.domains.aviation.live, 1);
  assert.equal(m.domains.aviation.liveCells, 1);
  const cell = path.join(out, 'v1', 'aviation', 'fine', '30_122.json.gz');
  assert.deepEqual(readGz(cell).rows.map(r => r.i), ['A1234/26']);
  assert.deepEqual(readGz(path.join(out, 'v1', 'aviation', 'live', 'fine', '30_122.json.gz')).rows.map(r => r.i), ['A2000/26']);
  assert.ok(existsSync(path.join(out, 'v1', 'maritime', 'fine', '22_120.json.gz')));
  const before = readFileSync(cell);
  const again = writeIndex(out, rows, {now, sources: {compiled: {items: 2}}});
  assert.equal(again.domains.aviation.changedCells, 0);
  assert.ok(readFileSync(cell).equals(before));
  writeIndex(out, {aviation: rows.aviation.slice(1), maritime: rows.maritime}, {now});
  assert.equal(existsSync(cell), false);
  // Next month the live row moves into the cells and its live cell goes.
  writeIndex(out, {aviation: rows.aviation.slice(1), maritime: rows.maritime}, {now: T('2027-01-02T00:00:00Z')});
  assert.equal(existsSync(path.join(out, 'v1', 'aviation', 'live', 'fine', '30_122.json.gz')), false);
  assert.deepEqual(readGz(cell).rows.map(r => r.i), ['A2000/26']);
});

test('builders read the history branches', () => {
  const compiled = tmp('similar-compiled-');
  mkdirSync(path.join(compiled, 'v1', 'items', '2026', '03'), {recursive: true});
  writeFileSync(path.join(compiled, 'v1', 'items', '2026', '03', '01.ndjson.gz'), gzipSync(`${JSON.stringify({src: 'x', item: notam()})}\n${JSON.stringify({src: 'y', item: notam({purpose: 'other'})})}\n`));
  assert.equal(compiledRows(compiled).aviation.length, 1);
  const nw = tmp('similar-navwarn-');
  mkdirSync(path.join(nw, 'v1', 'china-msa', '2026', '03'), {recursive: true});
  writeFileSync(path.join(nw, 'v1', 'china-msa', '2026', '03', '01.ndjson.gz'), gzipSync(JSON.stringify({status: 'read', kind: 'notice', bureau: 'b', title: 't — 沪航警1/26', publication: {date: '2026-03-01'}, text: '在30-30.00N 122-30.00E、30-30.00N 123-00.00E、31-00.00N 123-00.00E连线范围内实弹射击。'}) + '\n'));
  assert.equal(navwarnRows(nw).maritime.length, 1);
});

test('archive months: a finished month is kept as rows and not rebuilt; maritime first sighting spans months', async () => {
  const {record} = await import('../archive/store.mjs');
  const {archiveRows} = await import('../history/similar-build.mjs');
  const {createHash} = await import('node:crypto');
  const arch = tmp('similar-arch-');
  const tw = {id: 'tw1', sourceId: 'tw', sourceCountry: 'TW', start: T('2027-01-10T00:00:00Z'), title: '射擊', text: '實彈射擊', purpose: 'firing', shapes: [square(22, 120)]};
  const snap = (at, av, mar) => {
    const buildAt = new Date(T(at)).toISOString();
    const bytes = Buffer.from(JSON.stringify({
      schemaVersion: 1, buildAt,
      aviation: {items: av, statuses: [], fetchedAt: T(at)},
      maritime: {items: mar, sources: [], integration: {items: [], merges: []}},
      msil: {items: [], acquisition: {startedAt: buildAt, receipts: []}},
    }));
    const sha = createHash('sha256').update(bytes).digest('hex');
    return {manifest: {sha256: sha, buildAt, file: `snapshot-${sha.slice(0, 16)}.json`}, bytes};
  };
  record(arch, snap('2026-11-20T01:00:00Z', [notam()], [tw]));
  record(arch, snap('2026-11-25T01:00:00Z', [notam({detail: {title: '新しい題'}})], [tw]));
  record(arch, snap('2026-12-03T01:00:00Z', [notam({id: 'A2000/26', issued: T('2026-12-02T00:00:00Z')})], [tw]));
  const out = tmp('similar-out-');
  const logs = [];
  const first = archiveRows(arch, out, T('2026-12-12T09:00:00Z'), s => logs.push(s));
  assert.deepEqual(first.written, ['v1/src/archive/2026-11.ndjson.gz']);
  assert.deepEqual(logs, ['archive 2026/12: rebuilding 1 points', 'archive 2026/11: rebuilding 2 points']);
  const nov = first.rows.aviation.find(r => r.i === 'A1234/26');
  assert.equal(nov.t, '新しい題');
  // tw1 is listed in both months: one date, its first sighting in November.
  assert.deepEqual([...new Set(first.rows.maritime.map(r => r.a))], [S('2026-11-20T01:00:00Z')]);
  logs.length = 0;
  const second = archiveRows(arch, out, T('2026-12-12T11:00:00Z'), s => logs.push(s));
  assert.deepEqual(logs, ['archive 2026/12: rebuilding 1 points']);
  assert.deepEqual(second.written, []);
  assert.deepEqual(second.rows, first.rows);
});
