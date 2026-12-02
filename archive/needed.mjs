#!/usr/bin/env node
// Print the archive paths the next record needs that are not checked out yet:
// the newest point, the entry files it lists, and (when it stores only
// changes) the JSON of the full point those changes are based on. Used with
// `git sparse-checkout add` until nothing is missing.
//   node archive/needed.mjs <archive checkout>
import fs from 'node:fs';
import {ROOT, inArchive} from './store.mjs';

const dir = process.argv[2];
const here = rel => fs.existsSync(inArchive(dir, rel));
const read = rel => JSON.parse(fs.readFileSync(inArchive(dir, rel), 'utf8'));
const missing = new Set();
const want = rel => {
  if (!here(rel)) missing.add(`/${ROOT}/${rel}`);
  return here(rel);
};
if (here('latest.json')) {
  const top = read('latest.json').point;
  if (want(top)) {
    const point = read(top);
    // The full point is read for its ref lists and file names only.
    if (point.delta) want(point.delta.from);
    for (const file of point.files) want(file.name);
  }
}
if (missing.size) console.log([...missing].join('\n'));
