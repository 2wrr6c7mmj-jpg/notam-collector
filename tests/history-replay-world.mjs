// Shared by the tests of the past points as snapshots: a history checkout
// of the fixture rows, and a stand-in for the private compiler (the same
// output layout and manifest; each item compiled to an object of the
// published shape).
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {readFileSync, mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {buildIndex, srcHash} from '../history/replay-src.mjs';
import {replayRange} from '../history/replay-plan.mjs';
import {emit} from '../history/replay-emit.mjs';
import {COMPILED_SCHEMA, SOURCE_FILE, SOURCE_SCHEMA} from '../history/compiled.mjs';
import {sealSource} from '../history/replay-seal.mjs';
import {packDay} from '../history/xnotam.mjs';

export const T = (s) => Date.parse(s);
export const HOUR = 3600000, DAY = 24 * HOUR;
export const sha256 = (d) => createHash('sha256').update(d).digest('hex');
export const tmp = (p) => mkdtempSync(path.join(tmpdir(), p));
export const rows = readFileSync(new URL('./fixtures/history-replay/rows.ndjson', import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
export const dayText = (ms) => new Date(ms).toISOString().slice(0, 10);

/** A history checkout of the fixture rows: day files, and a state reading every day from `first` to `last` (read to its end unless `done` is false). */
export function historyDir({first = '2024-05-30', last = '2024-06-03', skip = [], done = true} = {}) {
  const dir = tmp('replay-hist-');
  const byDay = new Map();
  for (const r of rows) {
    const day = `20${r.ISSUE_TIME.slice(0, 2)}-${r.ISSUE_TIME.slice(2, 4)}-${r.ISSUE_TIME.slice(4, 6)}`;
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(r);
  }
  for (const [day, list] of byDay) {
    const file = path.join(dir, 'v1', 'aviation', ...day.split('-')) + '.ndjson.gz';
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileSync(file, packDay(list));
  }
  const days = {};
  for (let t = T(`${first}T00:00:00Z`); t <= T(`${last}T00:00:00Z`); t += DAY) if (!skip.includes(dayText(t))) days[dayText(t)] = {rows: 0};
  const state = {firstDay: first, next: dayText(T(`${last}T00:00:00Z`) + DAY), done, days};
  writeFileSync(path.join(dir, 'v1', 'state.json'), JSON.stringify(state));
  return {dir, state};
}

/** Stand-in for the private compiler: same output layout and manifest. As
 * the README has it, the input's replay-src.json (if any) is put beside the
 * manifest. */
export function compile(input, out, {revision = 'c'.repeat(64), shape = (item) => ({id: item.id, location: item.location, text: item.text, dataset: 'aviation', detail: {full: {status: null, period: 'p'}, title: 't'}})} = {}) {
  const names = [];
  const visit = (d, rel = '') => { for (const e of readdirSync(d, {withFileTypes: true}).sort((a, b) => (a.name < b.name ? -1 : 1))) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) visit(path.join(d, e.name), r); else if (e.name.endsWith('.ndjson')) names.push(r); } };
  visit(input);
  names.sort();
  const seen = new Set(), inputs = [], outputs = [];
  for (const name of names) {
    const text = readFileSync(path.join(input, name), 'utf8');
    const lines = text ? text.slice(0, -1).split('\n') : [];
    const outLines = [];
    for (const line of lines) {
      const item = JSON.parse(line), src = srcHash(item);
      if (seen.has(src)) continue;
      seen.add(src);
      outLines.push(JSON.stringify({src, item: shape(item)}) + '\n');
    }
    const plain = Buffer.from(outLines.join('')), packed = gzipSync(plain);
    const rel = `items/${name}.gz`;
    mkdirSync(path.dirname(path.join(out, 'v1', rel)), {recursive: true});
    writeFileSync(path.join(out, 'v1', rel), packed);
    inputs.push({path: name, sha256: sha256(text), lines: lines.length});
    outputs.push({path: rel, sha256: sha256(packed), ndjsonSha256: sha256(plain), lines: outLines.length});
  }
  const manifest = {schema: COMPILED_SCHEMA, compilerRevision: revision, russiaAip: {key: null}, runtime: {node: '24'}, items: seen.size, inputs, outputs};
  writeFileSync(path.join(out, 'v1', 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n');
  if (existsSync(path.join(input, SOURCE_FILE))) copyFileSync(path.join(input, SOURCE_FILE), path.join(out, 'v1', SOURCE_FILE));
  return manifest;
}

/** Write (or rewrite) the replay-src.json of a compiled checkout from its
 * manifest's inputs, as if sealed from `history` (tests only). */
export function writeSource(compiled, {history = HISTORY, collector = COLLECTOR, every = 2} = {}) {
  const m = JSON.parse(readFileSync(path.join(compiled, 'v1', 'manifest.json'), 'utf8'));
  const source = {schema: SOURCE_SCHEMA, history, collector, every, inputs: m.inputs};
  writeFileSync(path.join(compiled, 'v1', SOURCE_FILE), JSON.stringify(source));
  return source;
}

export const ARCHIVE_FIRST = '2024-06-02T11:14:34.483Z';
export const COLLECTOR = 'a'.repeat(40);
export const HISTORY = 'b'.repeat(40);

/** history, emitted (from history commit HISTORY), sealed and compiled for the whole range. */
export function world(opts = {}) {
  const {dir, state} = historyDir(opts);
  const index = buildIndex(rows);
  const range = replayRange(state, opts.archiveFirst ?? ARCHIVE_FIRST);
  const src = tmp('replay-src-');
  const every = opts.every ?? 2;
  const summary = emit({index, from: range.from, until: range.until, out: src, every, extra: {collector: COLLECTOR, history: opts.historyCommit ?? HISTORY}});
  const source = sealSource({dir: src, every});
  const compiled = tmp('replay-compiled-');
  const manifest = compile(src, compiled, opts);
  return {history: dir, state, index, range, src, summary, source, compiled, manifest};
}

