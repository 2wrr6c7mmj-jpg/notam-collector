// Read-only probe: list pages across each China MSA list read by the
// backfill's own list reader; which pages need the template marking, and
// whether every template row is read. One list page per bureau kept.
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {bureaus, pageUrl, listSize, listRows} from '../history/cn-msa.mjs';
import {client} from '../history/cn-backfill.mjs';
import {chinaFirstPageEntries} from '../site/lib/nav-china-first-page.ts';

const [outFile, fixtures] = process.argv.slice(2);
mkdirSync(fixtures, {recursive: true});
const search = client();
const out = {at: new Date().toISOString(), sources: {}};
for (const source of bureaus()) {
  const r = {pages: []};
  out.sources[source.id] = r;
  try {
    const first = await search.get(source.url);
    const size = listSize(first);
    r.size = size;
    const want = size.pages <= 20 ? Array.from({length: size.pages}, (_, i) => i + 1) : [...new Set([1, 2, 0.25, 0.5, 0.75, 0.9, 1.0].map((f) => (f <= 2 && Number.isInteger(f) ? f : Math.max(1, Math.round(size.pages * f)))))];
    for (const n of want) {
      const html = n === 1 ? first : await search.get(pageUrl(source.url, n));
      const p = {n, template: (String(html).match(/<li\b[^>]*\bclass\s*=\s*["'][^"']*\bmain_list_li\b[^"']*["'][^>]*>/gi) || []).length};
      let st; try { chinaFirstPageEntries(html, source.url, (s) => { st = s; }); p.collector = 'ok'; } catch (e) { p.collector = e.message.slice(0, 80); }
      p.matching = st?.matchingContainers;
      try { const rows = listRows(html, source.url); p.rows = rows.length; p.undated = rows.filter((x) => !x.date).length; p.attachments = rows.filter((x) => x.attachment).length; p.first = rows[0]?.date; p.last = rows.at(-1)?.date; if (p.collector !== 'ok') p.sample = rows.slice(0, 3).map((x) => x.title.slice(0, 40)); } catch (e) { p.error = e.message.slice(0, 120); }
      r.pages.push(p);
      if (n === want.at(-1)) writeFileSync(path.join(fixtures, `${source.id}-list-${n}.html`), html);
    }
  } catch (e) { r.error = `${e.constructor.name}: ${e.message}`; }
  console.log(source.id, JSON.stringify(r.pages.map((p) => [p.n, p.template, p.rows, p.collector === 'ok' ? 'ok' : 'FALLBACK', p.error || ''])), r.error || '');
}
out.requests = search.requests;
writeFileSync(outFile, JSON.stringify(out, null, 2));
