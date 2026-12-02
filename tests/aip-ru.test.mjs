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

// A stand-in for caica.ru and the parsers: tables big enough for the floors in build.FLOORS.
const FAKE = `
import os, update, build
def tables(n_areas=600, n_routes=1100, n_navaids=70):
  return {
    'areas': [{'id': 'UHR%d' % (1000 + i), 'polygon': [[45.0, 135.0]], 'geometry': {'type': 'circle', 'center': [45.0, 135.0], 'radius_km': 3}, 'geometry_flags': [], 'lateral_en': ''} for i in range(n_areas)],
    'routes': [{'designator': 'R%d' % i, 'points': [{'ident': 'P%dA' % i, 'lat': 45.0, 'lon': 135.0 + i / 1000}, {'ident': 'P%dB' % i, 'lat': 46.0, 'lon': 136.0 + i / 1000}]} for i in range(n_routes)],
    'navaids': [{'ident': 'N%d' % i, 'type': 'NDB', 'name': 'X', 'freq': '400', 'lat': 50.0, 'lon': 140.0} for i in range(n_navaids)]}
TEXT = {'12/26': 'AIRAC AMDT 12/26\\n26 NOV 26', '13/26': 'AIRAC AMDT 13/26\\n24 DEC 26'}
class Site:
  """Documents by name: (etag, amendment). Records every request."""
  def __init__(self, docs): self.docs, self.calls = docs, []
  def __call__(self, url, dest, validators=None):
    name = next(n for n, rel in build.DOCUMENTS.items() if url.endswith(rel.replace('.txt', '.pdf')))
    self.calls.append((name, bool(validators)))
    etag = self.docs[name][0]
    if validators and validators.get('etag') == etag: return None
    open(dest, 'w').write(self.docs[name][1])
    return {'etag': etag}
def make_parser(shrink=False):
  seen = []
  def parser(work, paths, groups):
    seen.append(list(groups))
    t = tables(n_areas=420 if shrink else 600)
    return {g: t[g] for g in groups}, {n: TEXT[open(paths[n]).read()] for g in groups for n in build.GROUPS[g]}
  return parser, seen
def run(d, site, today, *flags, parser=None):
  parser = parser or make_parser()[0]
  code = update.main(['--dir', d, '--today', today, *flags], fetcher=site, pause=0, parser=parser)
  return code, json.load(open(os.path.join(d, 'state.json')))
`;

test('update: the first read fetches everything; the next cycle asks with validators and rebuilds only changed groups', {skip: !python}, () => {
  const out = py(`${FAKE}
import tempfile, io, contextlib
d = tempfile.mkdtemp()
docs = {n: ('e1', '12/26') for n in build.DOCUMENTS}
site = Site(docs)
with contextlib.redirect_stdout(io.StringIO()):
  first = run(d, site, '2026-11-27')
first_calls = list(site.calls)
# Next cycle: only ENR 3.2 changed (a new amendment).
docs['ENR 3.2'] = ('e2', '13/26'); site.calls.clear()
parser, seen = make_parser()
with contextlib.redirect_stdout(io.StringIO()):
  second = run(d, site, '2026-12-24', parser=parser)
doc = json.load(open(d + '/ru-aip.json'))
# The same cycle again: nothing is due, nothing is fetched.
site.calls.clear()
with contextlib.redirect_stdout(io.StringIO()):
  third = run(d, site, '2026-12-25')
print(json.dumps({'first': [first[0], first[1]['checkedCycle'], len(first_calls), any(c for _, c in first_calls)],
  'second': [second[0], second[1]['checkedCycle'], seen], 'doc': [doc['airac'], doc['documents']['ENR 3.2'], doc['documents']['ENR 5.1']],
  'third': [third[0], len(site.calls)]}))
`);
  assert.deepEqual(out.first, [0, '2026-11-26', 7, false], 'seven full downloads, no validators yet');
  assert.deepEqual(out.second, [0, '2026-12-24', [['routes']]]);
  assert.deepEqual(out.doc, [{amdt: '13/26', effective: '2026-12-24'}, {amdt: '13/26', date: '2026-12-24'}, {amdt: '12/26', date: '2026-11-26'}]);
  assert.deepEqual(out.third, [0, 0]);
});

test('update: requests per cycle — 7 small conditional ones, plus full downloads only for a changed group', {skip: !python}, () => {
  const out = py(`${FAKE}
import tempfile, io, contextlib
d = tempfile.mkdtemp()
docs = {n: ('e1', '12/26') for n in build.DOCUMENTS}
site = Site(docs)
with contextlib.redirect_stdout(io.StringIO()):
  run(d, site, '2026-11-27')
site.calls.clear()
# The site has not moved to the new cycle yet: every answer is 304, nothing is parsed, the cycle stays open.
with contextlib.redirect_stdout(io.StringIO()):
  late = run(d, site, '2026-12-24')
late_calls = list(site.calls); site.calls.clear()
docs['ENR 3.2'] = ('e2', '13/26')
with contextlib.redirect_stdout(io.StringIO()):
  run(d, site, '2026-12-25')
print(json.dumps({'late': [late[0], late[1]['checkedCycle'], late_calls], 'changed': site.calls}))
`);
  assert.equal(out.late[0], 0);
  assert.equal(out.late[1], '2026-11-26', 'tried again tomorrow');
  assert.equal(out.late[2].length, 7);
  assert.ok(out.late[2].every(([, conditional]) => conditional));
  // 7 conditional requests, then the other three route documents in full; nothing else.
  assert.deepEqual(out.changed.filter(([, c]) => !c).map(([n]) => n).sort(), ['ENR 3.1.1', 'ENR 3.1.2', 'ENR 3.3']);
  assert.equal(out.changed.length, 10);
});

test('update: a failed read keeps the extract, fails the run, and after three failures waits for the next cycle', {skip: !python}, () => {
  const out = py(`${FAKE}
import tempfile, io, contextlib
d = tempfile.mkdtemp()
docs = {n: ('e1', '12/26') for n in build.DOCUMENTS}
with contextlib.redirect_stdout(io.StringIO()):
  run(d, Site(docs), '2026-11-27')
before = open(d + '/ru-aip.json').read()
def broken(url, dest, validators=None): raise OSError('connection reset')
codes, msgs = [], []
for day in ('2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27'):
  buf = io.StringIO()
  with contextlib.redirect_stdout(buf):
    codes.append(update.main(['--dir', d, '--today', day], fetcher=broken, pause=0))
  msgs.append(buf.getvalue().strip())
state = json.load(open(d + '/state.json'))
due_after = [update.due(state, update.dt.date(2026, 12, 28))[0], update.due(state, update.dt.date(2027, 1, 21))[0], update.due(state, update.dt.date(2026, 12, 28), True)[0]]
print(json.dumps({'codes': codes, 'msgs': msgs, 'kept': open(d + '/ru-aip.json').read() == before, 'due': due_after, 'failures': state['failures']['count']}))
`);
  assert.deepEqual(out.codes, [1, 1, 1, 0]);
  assert.match(out.msgs[0], /^::error::Russian AIP not updated \(1\/3 in cycle 2026-12-24\): connection reset$/);
  assert.match(out.msgs[2], /3\/3 .*No more tries until the next cycle/);
  assert.match(out.msgs[3], /failed 3 times; waiting for the next cycle/);
  assert.equal(out.kept, true);
  assert.deepEqual(out.due, [false, true, true], 'next cycle, or by hand with force');
  assert.equal(out.failures, 3);
});

test('update: a table that shrank by more than 10% is refused unless a person accepts the drop', {skip: !python}, () => {
  const out = py(`${FAKE}
import tempfile, io, contextlib
d = tempfile.mkdtemp()
docs = {n: ('e1', '12/26') for n in build.DOCUMENTS}
site = Site(docs)
with contextlib.redirect_stdout(io.StringIO()):
  run(d, site, '2026-11-27')
docs['ENR 5.1'] = ('e2', '13/26')
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
  refused = run(d, site, '2026-12-24', parser=make_parser(shrink=True)[0])[0]
areas_kept = len(json.load(open(d + '/ru-aip.json'))['areas'])
with contextlib.redirect_stdout(io.StringIO()):
  accepted = run(d, site, '2026-12-24', '--force', '--accept-drop', parser=make_parser(shrink=True)[0])[0]
print(json.dumps([refused, buf.getvalue(), areas_kept, accepted, len(json.load(open(d + '/ru-aip.json'))['areas'])]))
`);
  assert.equal(out[0], 1);
  assert.match(out[1], /areas: 420, down from 600/);
  assert.equal(out[2], 600);
  assert.equal(out[3], 0);
  assert.equal(out[4], 420);
});
