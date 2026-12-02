#!/usr/bin/env node
// Print the archive paths the next record needs that are not checked out yet:
// the newest point, the full point its changes are based on, and the entry
// files it lists. Used with `git sparse-checkout add` until nothing is missing.
//   node archive/needed.mjs <archive checkout>
import fs from 'node:fs';
import path from 'node:path';
import {ROOT} from './store.mjs';

const dir = process.argv[2];
const here = rel => fs.existsSync(path.join(dir, ROOT, rel));
const read = rel => JSON.parse(fs.readFileSync(path.join(dir, ROOT, rel), 'utf8'));
const safe = rel => /^[\w./-]+$/.test(rel) && !rel.split('/').includes('..');
const missing = new Set();
const want = rel => {
  if (!safe(rel)) throw new Error(`unexpected path in the archive: ${rel}`);
  if (!here(rel)) missing.add(`/${ROOT}/${rel}`);
  return here(rel);
};
if (here('latest.json')) {
  const points = [read('latest.json').point];
  for (const rel of points) {
    if (!want(rel)) continue;
    const point = read(rel);
    if (point.delta && !points.includes(point.delta.from)) points.push(point.delta.from);
    for (const file of point.files) want(file.name);
  }
}
if (missing.size) console.log([...missing].join('\n'));
