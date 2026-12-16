// Read-only probe for the China MSA backfill: the waiting rows of one day
// (from the backfill's state) are read through the backfill's own client and
// parser; the pages of the rows that do not read, and two that do, are kept.
//   node --experimental-transform-types --import ./runtime/register.mjs tools/cn-navwarn-probe-day.mjs <state.json> <day> <out.json> <fixtures dir>
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {bureaus, articleRow, articleMarks} from '../history/cn-msa.mjs';
import {client} from '../history/cn-backfill.mjs';

const [stateFile, day, outFile, fixtures] = process.argv.slice(2);
mkdirSync(fixtures, {recursive: true});
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
const rows = state.pending.filter((r) => String(r.date).slice(0, 10) === day);
const sources = bureaus();
const search = client();
const out = {at: new Date().toISOString(), day, rows: []};
let keptBad = 0, keptGood = 0;
for (const r of rows) {
  const source = sources.find((s) => s.id === r.bureau) || sources[0];
  const o = {bureau: r.bureau, url: r.url, title: r.title};
  try {
    const html = await search.get(r.url, {article: true});
    const row = await articleRow(html, r, source);
    Object.assign(o, {status: row.status, kind: row.kind, textLength: row.text?.length || 0, error: row.error, bytes: String(html).length, marks: articleMarks(html)});
    const name = path.basename(new URL(r.url).pathname);
    if (row.status !== 'read' && keptBad < 10) { writeFileSync(path.join(fixtures, `bad-${r.bureau}-${name}`), String(html).slice(0, 300000)); keptBad++; }
    if (row.status === 'read' && keptGood < 2) { writeFileSync(path.join(fixtures, `good-${r.bureau}-${name}`), String(html).slice(0, 300000)); keptGood++; }
  } catch (e) {
    Object.assign(o, {status: 'error', error: `${e.constructor.name}: ${e.message}`.slice(0, 300)});
  }
  out.rows.push(o);
  console.log(o.bureau, o.status, o.url.slice(-37), o.error || '');
}
const counts = {};
for (const r of out.rows) counts[r.status] = (counts[r.status] || 0) + 1;
out.counts = counts;
writeFileSync(outFile, JSON.stringify(out, null, 1));
console.log(JSON.stringify(counts));
