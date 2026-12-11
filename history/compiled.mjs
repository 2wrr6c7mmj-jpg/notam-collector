// The compiled items of past points (the `history-compiled` branch, pushed
// from the private side after the compiler ran on the output of
// replay-emit.mjs; README "Past points as snapshots", step 2):
//
//   v1/manifest.json                    written by the compiler: its revision,
//                                       and each output file's sha256 and lines
//   v1/items/YYYY/MM/DD.ndjson.gz       one line per distinct source item, in the
//                                       day it was first written:
//                                       {"src": srcHash of the source item, "item": the compiled item}
//
// checkCompiled reads every file and checks it against the manifest (gzip
// sha256, text sha256, line count), that nothing else is there, and that each
// src is in one line only. compiledItems looks compiled items up by src,
// reading a day file only when an item is not among those of the last point.
//
//   node history/compiled.mjs --dir <history-compiled checkout>
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

export const COMPILED_SCHEMA = 'notam-history-compiled-1';
const HEX64 = /^[a-f0-9]{64}$/;
const ITEM_FILE = /^items\/\d{4}\/\d{2}\/\d{2}\.ndjson\.gz$/;
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function fail(errors) {
  const e = new Error(`history-compiled does not match its manifest:\n${errors.slice(0, 20).join('\n')}${errors.length > 20 ? `\n… ${errors.length - 20} more` : ''}`);
  e.errors = errors;
  throw e;
}

/** Every file under `root`, relative, with / between the parts. */
function filesUnder(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, {recursive: true, withFileTypes: true})
    .filter((d) => !d.isDirectory())
    .map((d) => path.relative(root, path.join(d.parentPath ?? d.path, d.name)).split(path.sep).join('/'))
    .sort();
}

/** The lines of one item file: [{src, text}] (text: the item's JSON). */
export function itemLines(text, name) {
  if (text && !text.endsWith('\n')) throw new Error(`${name}: the last line has no newline`);
  return (text ? text.slice(0, -1).split('\n') : []).map((line, i) => {
    let row;
    try { row = JSON.parse(line); } catch { throw new Error(`${name}:${i + 1}: not JSON`); }
    const keys = row && typeof row === 'object' && !Array.isArray(row) ? Object.keys(row) : [];
    if (keys.join() !== 'src,item' || !HEX64.test(row.src) || !row.item || typeof row.item !== 'object' || Array.isArray(row.item))
      throw new Error(`${name}:${i + 1}: not {"src", "item"}`);
    return {src: row.src, text: JSON.stringify(row.item)};
  });
}

/**
 * Check a history-compiled checkout against its manifest. Returns
 * {manifest, files: [{path, day, lines}], where: Map src -> index in files}.
 * Throws with every difference found.
 */
export function checkCompiled(dir) {
  const root = path.join(dir, 'v1');
  const errors = [];
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')); } catch (e) { fail([`v1/manifest.json: ${e.message}`]); }
  if (manifest?.schema !== COMPILED_SCHEMA) errors.push(`v1/manifest.json: schema is not ${COMPILED_SCHEMA}`);
  if (!HEX64.test(manifest?.compilerRevision ?? '')) errors.push('v1/manifest.json: no compilerRevision');
  const outputs = Array.isArray(manifest?.outputs) ? manifest.outputs : (errors.push('v1/manifest.json: no outputs'), []);
  const inputs = Array.isArray(manifest?.inputs) ? manifest.inputs : [];
  if (inputs.map((r) => `items/${r.path}.gz`).join('\n') !== outputs.map((r) => r.path).join('\n'))
    errors.push('v1/manifest.json: the outputs are not one for each input, in order');
  const listed = new Set();
  outputs.forEach((row, i) => {
    if (!ITEM_FILE.test(row?.path ?? '')) errors.push(`outputs[${i}]: ${JSON.stringify(row?.path)} is not items/YYYY/MM/DD.ndjson.gz`);
    else if (listed.has(row.path)) errors.push(`${row.path}: listed twice`);
    else if (i && row.path <= outputs[i - 1].path) errors.push(`${row.path}: out of order`);
    listed.add(row?.path);
  });
  const present = [...filesUnder(root)].filter((f) => f !== 'manifest.json');
  for (const f of present) if (!listed.has(f)) errors.push(`v1/${f}: not in the manifest`);
  if (errors.length) fail(errors);

  const files = [], where = new Map();
  let total = 0;
  for (const row of outputs) {
    const file = path.join(root, ...row.path.split('/'));
    if (!fs.existsSync(file)) { errors.push(`v1/${row.path}: missing`); continue; }
    const packed = fs.readFileSync(file);
    if (sha256(packed) !== row.sha256) { errors.push(`v1/${row.path}: sha256 does not match`); continue; }
    let text;
    try { text = gunzipSync(packed); } catch (e) { errors.push(`v1/${row.path}: ${e.message}`); continue; }
    if (sha256(text) !== row.ndjsonSha256) errors.push(`v1/${row.path}: the sha256 of its lines does not match`);
    let lines;
    try { lines = itemLines(text.toString('utf8'), `v1/${row.path}`); } catch (e) { errors.push(e.message); continue; }
    if (lines.length !== row.lines) errors.push(`v1/${row.path}: ${lines.length} lines, the manifest says ${row.lines}`);
    const at = files.length;
    for (const {src} of lines) {
      if (where.has(src)) errors.push(`${src}: in v1/${files[where.get(src)].path} and v1/${row.path}`);
      else where.set(src, at);
    }
    total += lines.length;
    files.push({path: row.path, day: row.path.slice(6, 16).replaceAll('/', '-'), lines: lines.length});
  }
  if (manifest.items !== total) errors.push(`v1/manifest.json: items ${manifest.items}, the files hold ${total}`);
  if (errors.length) fail(errors);
  return {manifest, files, where};
}

/**
 * Look compiled items up by src. `checked`: what checkCompiled returned.
 * take(srcs) gives [item JSON text] in the order of srcs, or throws listing
 * every src not found (error.missing). Items of the last call are kept; a
 * day file is read again only for an item that was not among them (the last
 * `keepFiles` files read are kept too).
 */
export function compiledItems(dir, checked, {keepFiles = 4} = {}) {
  let live = new Map();
  const recent = new Map();
  const fileLines = (i) => {
    if (recent.has(i)) {
      const lines = recent.get(i);
      recent.delete(i);
      recent.set(i, lines);
      return lines;
    }
    const {path: rel} = checked.files[i];
    const lines = new Map(itemLines(gunzipSync(fs.readFileSync(path.join(dir, 'v1', ...rel.split('/')))).toString('utf8'), rel).map((l) => [l.src, l.text]));
    recent.set(i, lines);
    if (recent.size > keepFiles) recent.delete(recent.keys().next().value);
    return lines;
  };
  let reads = 0;
  return {
    take(srcs) {
      const next = new Map(), missing = [];
      for (const src of srcs) {
        if (next.has(src)) continue;
        let text = live.get(src);
        if (text === undefined) {
          const i = checked.where.get(src);
          if (i === undefined) { missing.push(src); continue; }
          if (!recent.has(i)) reads++;
          text = fileLines(i).get(src);
        }
        next.set(src, text);
      }
      if (missing.length) {
        const e = new Error(`${missing.length} source items are not in history-compiled`);
        e.missing = missing;
        throw e;
      }
      live = next;
      return srcs.map((src) => next.get(src));
    },
    get fileReads() { return reads; },
  };
}

function main(argv) {
  if (argv[0] !== '--dir' || !argv[1] || argv.length !== 2) throw new Error('Usage: compiled.mjs --dir <history-compiled checkout>');
  const {manifest, files} = checkCompiled(argv[1]);
  console.log(`history-compiled matches its manifest: ${files.length} files, ${manifest.items} items, compilerRevision ${manifest.compilerRevision}.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(1); }
}
