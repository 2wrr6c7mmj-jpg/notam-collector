#!/usr/bin/env node
// Print the archive paths the next record needs that are not checked out yet:
// the newest point, the entry files it lists, and (when it stores only
// changes) the JSON of the full point those changes are based on. Used with
// `git sparse-checkout add` until nothing is missing.
//   node archive/needed.mjs <archive checkout>
//
// With --months, print instead the month indexes the next record may add a
// row to: the month of the newest point and the current UTC month (a point
// built in between finds no file on the branch, as the newest point is the
// last one). Only these are checked out, not every month.
//   node archive/needed.mjs --months [--now <ISO time>] <archive checkout>
import fs from 'node:fs';
import {parseArgs} from 'node:util';
import {ROOT, inArchive} from './store.mjs';
import {monthPathOf} from './format.mjs';

const {values, positionals} = parseArgs({
  options: {months: {type: 'boolean'}, now: {type: 'string'}},
  allowPositionals: true,
});
const dir = positionals[0];
if (!dir) throw new Error('usage: needed.mjs [--months] <archive checkout>');
const here = rel => fs.existsSync(inArchive(dir, rel));
const read = rel => JSON.parse(fs.readFileSync(inArchive(dir, rel), 'utf8'));

if (values.months) {
  const months = new Set([monthPathOf(values.now ?? new Date().toISOString())]);
  if (here('latest.json')) months.add(monthPathOf(read('latest.json').buildAt));
  console.log([...months].map(rel => `/${ROOT}/${rel}`).join('\n'));
} else {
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
}
