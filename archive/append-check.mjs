#!/usr/bin/env node
// Run on the staged changes of an archive checkout, before the commit, after
// the check that every other change is a new file. The indexes that may be
// rewritten only gain rows:
//   v1/index/YYYY/MM/DD.json and v1/months/YYYY/MM.json keep every row they
//     had, in place, and nothing else changes in them;
//   a month index has rows [buildAt, sha16] in build order, and the newest
//     point (v1/latest.json as staged) is the last row of its month;
//   latest.json keeps the firstBuildAt it had.
//   node archive/append-check.mjs <archive checkout>
import {execFileSync} from 'node:child_process';
import {monthPathOf} from './format.mjs';
import {ROOT} from './store.mjs';

const dir = process.argv[2];
if (!dir) throw new Error('usage: append-check.mjs <archive checkout>');
const git = (...args) => execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8', maxBuffer: 1 << 26});
const staged = rel => JSON.parse(git('show', `:${rel}`));
const before = rel => JSON.parse(git('show', `HEAD:${rel}`));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const DAY = /^v1\/index\/\d{4}\/\d{2}\/\d{2}\.json$/;
const MONTH = /^v1\/months\/\d{4}\/\d{2}\.json$/;
const ROW = /^[a-f0-9]{16}$/;
const errors = [];
const changes = git('diff', '--cached', '--name-status', '--no-renames')
  .split('\n')
  .filter(Boolean)
  .map(line => line.split('\t'));

for (const [status, rel] of changes) {
  if (!DAY.test(rel) && !MONTH.test(rel)) continue;
  const now = staged(rel);
  if (!same(Object.keys(now), ['points']) || !Array.isArray(now.points)) {
    errors.push(`${rel}: not {"points": [...]}`);
    continue;
  }
  if (MONTH.test(rel)) {
    let last = -Infinity;
    for (const row of now.points) {
      const t = Array.isArray(row) && row.length === 2 && typeof row[0] === 'string' ? Date.parse(row[0]) : NaN;
      if (!(t > last) || !ROW.test(row[1]) || `${ROOT}/${monthPathOf(row[0])}` !== rel) {
        errors.push(`${rel}: row ${JSON.stringify(row)} is out of order or out of place`);
        break;
      }
      last = t;
    }
  }
  if (status === 'M') {
    const was = before(rel).points;
    if (!same(now.points.slice(0, was.length), was)) errors.push(`${rel}: rows it had were changed or removed`);
  } else if (status !== 'A') errors.push(`${rel}: ${status} is not allowed`);
}

if (changes.some(([, rel]) => rel === `${ROOT}/latest.json`)) {
  const top = staged(`${ROOT}/latest.json`);
  const month = `${ROOT}/${monthPathOf(top.buildAt)}`;
  let rows = [];
  try {
    rows = staged(month).points;
  } catch {
    errors.push(`${month}: the newest point's month index is not staged`);
  }
  if (rows.length && !same(rows.at(-1), [top.buildAt, top.sha256.slice(0, 16)]))
    errors.push(`${month}: the newest point is not its last row`);
  let was = null;
  try {
    was = before(`${ROOT}/latest.json`);
  } catch {
    /* the first point */
  }
  if (was?.firstBuildAt && was.firstBuildAt !== top.firstBuildAt)
    errors.push(`${ROOT}/latest.json: firstBuildAt changed`);
}

if (errors.length) {
  console.log(`::error::The archive indexes may only gain rows:\n${errors.join('\n')}`);
  process.exit(1);
}
console.log('The indexes only gained rows.');
