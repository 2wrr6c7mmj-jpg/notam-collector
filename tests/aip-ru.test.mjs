// The Russian AIP extract (aip-ru/): AIRAC cycle timing, the cut-down build and
// the checks that keep a broken or older extract from replacing the saved one.
// Runs Python 3 (as the workflow does); offline, fixtures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const python = spawnSync('python3', ['--version']).status === 0;

/** Run Python with aip-ru/ importable; the script prints one JSON value. */
function py(script) {
  const r = spawnSync('python3', ['-c', `import sys, json\nsys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'aip-ru'))})\n${script}`], {encoding: 'utf8', cwd: mkdtempSync(path.join(tmpdir(), 'aip-')), env: {...process.env, PYTHONDONTWRITEBYTECODE: '1'}});
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('AIRAC cycles: a cycle is read once, the next one after its effective date', {skip: !python}, () => {
  const out = py(`
import datetime as dt, update
d = dt.date.fromisoformat
print(json.dumps([
  update.airac_on_or_before(d('2026-12-03')).isoformat(),
  update.airac_on_or_before(d('2026-12-24')).isoformat(),
  update.airac_on_or_before(d('2027-01-21')).isoformat(),
  update.due({'checkedCycle': '2026-11-26'}, d('2026-12-23')),
  update.due({'checkedCycle': '2026-11-26'}, d('2026-12-24')),
  update.due({}, d('2026-12-03')),
  update.due({'checkedCycle': '2026-11-26'}, d('2026-12-03'), True),
]))`);
  assert.deepEqual(out, [
    '2026-11-26', '2026-12-24', '2027-01-21',
    [false, '2026-11-26'], [true, '2026-12-24'], [true, '2026-11-26'], [true, '2026-11-26'],
  ]);
});

test('ENR 5.1 areas: circle, arc ring, ellipse, corridor, state border; nothing west of 95E', {skip: !python}, () => {
  const fixture = path.join(ROOT, 'tests/fixtures/aip-ru/enr5.1.txt');
  const out = py(`
import subprocess, os
subprocess.run([sys.executable, os.path.join(${JSON.stringify(ROOT)}, 'aip-ru/parse/parse_enr5.py'), 'areas.json', ${JSON.stringify(fixture)}], check=True, capture_output=True)
import build
areas = json.load(open('areas.json'))
texts = {n: 'AIRAC AMDT 11/26\\n29 OCT 26' for n in build.DOCUMENTS}
texts['ENR 4.1'] = 'AIRAC AMDT 12/26\\n26 NOV 26'
tables = {'areas': areas,
  'routes': [{'designator': 'KR477', 'points': [{'ident': 'OBATI', 'lat': 46.75389, 'lon': 142.71389}, {'ident': 'PESUM', 'lat': 46.54583, 'lon': 142.90833}]},
             {'designator': 'UL999', 'points': [{'ident': 'WESTA', 'lat': 55, 'lon': 37}, {'ident': 'WESTB', 'lat': 56, 'lon': 38}]}],
  'navaids': [{'ident': 'IN', 'type': 'DME', 'name': 'EKIMCHAN', 'freq': '110.30', 'lat': 53.078056, 'lon': 132.948056},
              {'ident': 'PWK', 'type': 'VORDME', 'name': 'PEVEK', 'freq': '110,0 CH', 'lat': 69.8025, 'lon': 170.591944},
              {'ident': 'MR', 'type': 'DVOR', 'name': 'MOSCOW/', 'freq': '114.35', 'lat': 55.978889, 'lon': 37.328056}]}
doc = build.build(tables, texts, '2026-12-03')
print(json.dumps(doc))`);
  assert.deepEqual(out.airac, {amdt: '12/26', effective: '2026-11-26'});
  assert.match(out.datum, /PZ-90\.11/);
  assert.deepEqual(Object.keys(out.areas), ['UHD406', 'UHD412', 'UHD413', 'UHP316', 'UHP320', 'UHR1582']);
  const a = out.areas;
  assert.deepEqual([a.UHP320.c, a.UHP320.r], [[48.18667, 135.04333], 4]);
  assert.equal(a.UHP316.i, 1, 'arc ring is marked interpolated');
  assert.equal(a.UHD412.i, 1, 'ellipse ring is marked interpolated');
  assert.equal(a.UHD412.p.length, 49);
  assert.deepEqual([a.UHD413.l, a.UHD413.w], [[[42.25, 133.03333], [42.46667, 133.5]], 5]);
  assert.equal(a.UHR1582.b, 1, 'the state border edge is marked');
  assert.equal(a.UHD406.b, undefined);
  assert.deepEqual(a.UHD406.p[0], a.UHD406.p.at(-1));
  assert.deepEqual(out.routes, {KR477: ['OBATI', 'PESUM']});
  assert.deepEqual(out.navaids.map(v => v.slice(0, 4)), [['IN', 'DME', 'EKIMCHAN', 110.3], ['PWK', 'VORDME', 'PEVEK', 110]]);
});

test('checks: a shrunken, older or malformed extract does not replace the saved one', {skip: !python}, () => {
  const out = py(`
import build, copy
def doc(n_areas, amdt='12/26', eff='2026-11-26'):
  return {'schema': 'ru-aip-1', 'airac': {'amdt': amdt, 'effective': eff},
    'areas': {'UHR%d' % (1000 + i): {'k': 'R', 'c': [45.0, 135.0], 'r': 3} for i in range(n_areas)},
    'routes': {'R%d' % i: ['P%d' % i, 'Q%d' % i] for i in range(300)},
    'points': dict([('P%d' % i, [45.0, 135.0]) for i in range(1000)] + [('Q%d' % i, [46.0, 136.0]) for i in range(1000)]),
    'navaids': [['A%d' % i, 'NDB', 'X', 400.0, 50.0, 140.0] for i in range(60)]}
def verdict(new, prev=None):
  try:
    build.check(new, prev); return 'ok'
  except ValueError as e:
    return str(e)
bad = doc(500); bad['areas']['UHR1000'] = {'k': 'R', 'p': [[45, 135], [46, 136]]}
open_route = doc(500); open_route['routes']['R0'] = ['P0', 'NOPE']
print(json.dumps([
  verdict(doc(500)), verdict(doc(500), doc(520)), verdict(doc(440), doc(500)), verdict(doc(399)),
  verdict(doc(500, '11/26', '2026-10-29'), doc(500)), verdict(doc(500, '01/27', '2027-01-21'), doc(500)),
  verdict(bad), verdict(open_route)]))`);
  assert.equal(out[0], 'ok');
  assert.equal(out[1], 'ok', 'a few fewer areas is fine');
  assert.match(out[2], /areas: 440, down from 500/);
  assert.match(out[3], /fewer than 400/);
  assert.match(out[4], /older than the saved version/);
  assert.equal(out[5], 'ok', 'the year turns over: 01/27 is newer than 12/26');
  assert.match(out[6], /bad geometry for UHR1000/);
  assert.match(out[7], /bad route R0/);
});
