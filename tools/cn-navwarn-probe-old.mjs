// Read-only probe for the China MSA backfill: on each list, the oldest rows of
// the last page and one row a quarter of the way down are read through the
// backfill's own client and parser, and the page after the last is fetched to
// see what the site answers there.
//   node --experimental-transform-types --import ./runtime/register.mjs tools/cn-navwarn-probe-old.mjs <out.json> <fixtures dir>
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {bureaus, pageUrl, listSize, listRows, articleRow, USER_AGENT} from '../history/cn-msa.mjs';
import {client} from '../history/cn-backfill.mjs';

const [outFile, fixtures] = process.argv.slice(2);
mkdirSync(fixtures, {recursive: true});
const search = client();
const wait = (ms) => new Promise((s) => setTimeout(s, ms));
async function raw(url) {
  await wait(5000);
  try {
    const res = await fetch(url, {headers: {'user-agent': USER_AGENT}, redirect: 'manual', signal: AbortSignal.timeout(60000)});
    const body = await res.text();
    return {status: res.status, location: res.headers.get('location') ? new URL(res.headers.get('location'), url).pathname : null, body};
  } catch (e) {
    return {status: 0, error: String(e.cause?.code || e.message), body: ''};
  }
}
async function article(source, r, keep) {
  const out = {listDate: r.date, title: r.title, url: r.url};
  try {
    const html = await search.get(r.url, {article: true});
    const row = await articleRow(html, r, source);
    Object.assign(out, {status: row.status, kind: row.kind, ownId: row.ownId, publication: row.publication, references: row.references, textLength: row.text?.length || 0, text: row.text?.slice(0, 160), error: row.error});
    if (keep) writeFileSync(path.join(fixtures, keep), String(html).slice(0, 200000));
  } catch (e) {
    Object.assign(out, {status: 'error', error: `${e.constructor.name}: ${e.message}`});
  }
  return out;
}
const out = {at: new Date().toISOString(), sources: {}};
for (const source of bureaus()) {
  const r = {};
  out.sources[source.id] = r;
  try {
    const first = await search.get(source.url);
    const size = listSize(first);
    r.size = size;
    const quarter = Math.max(1, Math.round(size.pages * 0.75));
    const qrows = listRows(await search.get(pageUrl(source.url, quarter)), source.url);
    r.quarterPage = {page: quarter, first: qrows[0]?.date, last: qrows.at(-1)?.date};
    const last = listRows(await search.get(pageUrl(source.url, size.pages)), source.url);
    r.lastPage = {page: size.pages, rows: last.length, dates: last.map((x) => x.date), undated: last.filter((x) => !x.date).length, attachments: last.filter((x) => x.attachment).length};
    r.articles = [];
    const oldest = last.filter((x) => x.date && !x.attachment).slice(-2);
    for (const [i, x] of oldest.entries()) r.articles.push(await article(source, x, ['js', 'jx-local', 'cj'].includes(source.id) && i === oldest.length - 1 ? `${source.id}-oldest.html` : null));
    const q = qrows.find((x) => x.date && !x.attachment);
    if (q) r.articles.push(await article(source, q, null));
    const beyond = await raw(pageUrl(source.url, size.pages + 1));
    let rows = null;
    try { rows = listRows(beyond.body, source.url).length; } catch (e) { rows = `throws: ${e.message.slice(0, 80)}`; }
    r.beyond = {page: size.pages + 1, status: beyond.status, location: beyond.location, error: beyond.error, bytes: beyond.body.length, size: listSize(beyond.body), rows};
  } catch (e) {
    r.error = `${e.constructor.name}: ${e.message}`;
  }
  console.log(source.id, JSON.stringify({size: r.size, last: r.lastPage?.dates?.slice(-2), arts: r.articles?.map((a) => [a.listDate, a.status, a.kind, a.ownId, a.textLength]), beyond: r.beyond && {status: r.beyond.status, rows: r.beyond.rows}, error: r.error}));
}
out.requests = search.requests;
writeFileSync(outFile, JSON.stringify(out, null, 2));
