// Seal the source items of past points (README "Past points as snapshots",
// step 1) once every chunk of replay-emit.mjs is written into one directory:
//
//   node history/replay-seal.mjs --dir <dir> [--history-commit <sha>] [--every <hours>] [--chunks <JSON>]
//
// checks that the emit-<day>.json follow each other day after day, all from
// the same history and collector commits and the same hours between points
// (and, with --chunks, that they are the planned chunks), that the .ndjson
// files are the days they wrote, and writes replay-src.json (SOURCE_FILE):
// the history commit and each .ndjson file's sha256 and lines, in the
// compiler's order. It goes beside the compiler's manifest in
// history-compiled, where the recorder checks it (compiled.mjs,
// replay-record.mjs). Reads no rows: it needs neither the dependencies nor
// the collector's TypeScript.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {EVERY_HOURS, checkEvery, dayOf} from './replay-plan.mjs';
import {SOURCE_FILE, SOURCE_SCHEMA} from './compiled.mjs';

/** The .ndjson files under `dir`, by their path from it with / between the
 * parts, in the order the compiler reads them (plain string order). */
function ndjsonFiles(dir) {
  return fs.readdirSync(dir, {recursive: true, withFileTypes: true})
    .filter((d) => d.isFile() && d.name.endsWith('.ndjson'))
    .map((d) => path.relative(dir, path.join(d.parentPath ?? d.path, d.name)).split(path.sep).join('/'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const SHA1 = /^[a-f0-9]{40}$/;

/**
 * Check the chunks written into `dir` and write its replay-src.json.
 * `history`: the commit every chunk must have read (the plan's); `chunks`:
 * the planned [{from, to, points}] (optional). Returns what was written.
 */
export function sealSource({dir, history = null, every = EVERY_HOURS, chunks = null}) {
  const names = fs.readdirSync(dir).filter((f) => /^emit-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  if (!names.length) throw new Error(`No emit-<day>.json in ${dir}`);
  const runs = names.map((f) => ({file: f, ...JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))}));
  const errors = [];
  const same = (key, want) => {
    for (const r of runs) if (r[key] !== want) errors.push(`${r.file}: ${key} ${JSON.stringify(r[key])}, not ${JSON.stringify(want)}`);
  };
  same('history', history ?? runs[0].history);
  same('collector', runs[0].collector);
  same('every', every);
  if (!SHA1.test(runs[0].history ?? '')) errors.push(`${runs[0].file}: no history commit`);
  if (!SHA1.test(runs[0].collector ?? '')) errors.push(`${runs[0].file}: no collector commit`);
  runs.slice(1).forEach((r, i) => {
    if (dayOf(Date.parse(runs[i].until)) !== r.from || !runs[i].until.endsWith('T00:00:00.000Z'))
      errors.push(`${r.file}: does not follow ${runs[i].file} (which ends at ${runs[i].until})`);
  });
  if (chunks) {
    const want = chunks.map((c) => `${c.from} ${c.points}`).join(', '), got = runs.map((r) => `${r.from} ${r.points}`).join(', ');
    if (want !== got) errors.push(`The chunks written (${got}) are not the chunks planned (${want})`);
  }
  const days = runs.flatMap((r) => r.days.map((d) => `${d.day.replaceAll('-', '/')}.ndjson`)).sort();
  const files = ndjsonFiles(dir);
  if (days.join('\n') !== files.join('\n')) errors.push(`The .ndjson files are not the days the chunks wrote (${files.length} files, ${days.length} days)`);
  if (errors.length) throw new Error(`The source items cannot be sealed:\n${errors.join('\n')}`);
  const inputs = files.map((name) => {
    const bytes = fs.readFileSync(path.join(dir, ...name.split('/')));
    let lines = 0;
    for (const b of bytes) if (b === 10) lines++;
    if (bytes.length && bytes.at(-1) !== 10) lines++;
    return {path: name, sha256: createHash('sha256').update(bytes).digest('hex'), lines};
  });
  const source = {
    schema: SOURCE_SCHEMA, history: runs[0].history, collector: runs[0].collector, every,
    from: runs[0].from, until: runs.at(-1).until, points: runs.reduce((n, r) => n + r.points, 0),
    items: runs.reduce((n, r) => n + r.items, 0), inputs,
  };
  fs.writeFileSync(path.join(dir, SOURCE_FILE), JSON.stringify(source, null, 1) + '\n', {flag: 'wx'});
  return source;
}

const USAGE = 'Usage: replay-seal.mjs --dir <dir> [--history-commit <sha>] [--every <hours>] [--chunks <JSON>]';

function main(argv) {
  const opt = {every: EVERY_HOURS};
  for (let i = 0; i < argv.length; i += 2) {
    const v = argv[i + 1];
    const key = {'--dir': 'dir', '--history-commit': 'history', '--every': 'every', '--chunks': 'chunks'}[argv[i]];
    if (!key || v === undefined) throw new Error(USAGE);
    opt[key] = key === 'every' ? Number(v) : key === 'chunks' ? JSON.parse(v) : v;
  }
  if (!opt.dir) throw new Error(USAGE);
  checkEvery(opt.every);
  const source = sealSource(opt);
  console.log(`Sealed ${source.inputs.length} files (${source.points} points from ${source.from} to before ${source.until}, ${source.items} items) from history ${source.history}.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try { main(process.argv.slice(2)); } catch (e) { console.log(`::error::${e.message.split('\n')[0]}`); console.error(e.message); process.exit(1); }
}
