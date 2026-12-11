// Read-only probe, round 3: how far back the China MSA warning list goes, an
// article's full text, and the warning lists of the other local MSAs.
import {writeFileSync} from 'node:fs';
const UA = 'notam-archive';
const out = {};
const wait = (ms) => new Promise((s) => setTimeout(s, ms));
const text = (h) => h.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
async function get(url) {
  try {
    const res = await fetch(url, {headers: {'user-agent': UA}, signal: AbortSignal.timeout(30000)});
    const body = await res.text(); await wait(3000);
    return {status: res.status, body};
  } catch (e) { await wait(3000); return {error: String(e.cause?.code || e.message), body: ''}; }
}
const items = (b) => [...b.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']*\/article\/\d{4}\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].map((m) => ({href: m[1], t: text(m[2])}));
const SH = 'https://www.msa.gov.cn/94df14ce1110415da44e67593e76619f';
for (const n of [100, 150, 200, 250, 300, 350]) {
  const p = await get(`${SH}/index_${n}.jhtml`);
  const it = items(p.body);
  out[`sh page ${n}`] = {status: p.status, count: it.length, first: it[0]?.t, last: it.at(-1)?.t};
}
const first = await get(`${SH}/index.jhtml`);
const b = first.body;
// Left menu / other bureaus: every *.jhtml link with its text.
out.menu = [...new Set([...b.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']*\.jhtml)["'][^>]*>([\s\S]*?)<\/a>/gi)].map((m) => `${text(m[2]).slice(0, 30)} ${m[1]}`))].slice(0, 80);
out.pagina = b.slice(b.indexOf('pagina') - 300, b.indexOf('pagina') + 1500).replace(/\s+/g, ' ').slice(0, 1800);
const it = items(b);
for (const a of it.slice(0, 2)) {
  const r = await get(new URL(a.href, 'https://www.msa.gov.cn/').href);
  const t = text(r.body);
  const i = t.indexOf(a.t.split('—')[0]);
  out[`article ${a.t}`] = t.slice(Math.max(0, t.indexOf('航警') - 300), t.indexOf('航警') + 1500);
}
writeFileSync(process.argv[2], JSON.stringify(out, null, 1));
console.log(Object.keys(out).join('\n'));
