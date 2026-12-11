// Read-only probe, round 2: China MSA list paging and an article body; NGA
// past HYDROPAC warnings; other Russian sources.
import {writeFileSync} from 'node:fs';
const UA = 'notam-archive';
const out = {};
const wait = (ms) => new Promise((s) => setTimeout(s, ms));
async function get(url, opt = {}) {
  const r = {url};
  try {
    const res = await fetch(url, {headers: {'user-agent': UA}, redirect: 'follow', signal: AbortSignal.timeout(30000), ...opt});
    r.status = res.status; r.final = res.url; r.type = res.headers.get('content-type');
    r.body = await res.text(); r.length = r.body.length;
  } catch (e) { r.error = String(e.cause?.code || e.message); }
  await wait(3000);
  return r;
}
const text = (h) => h.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
// China: the list page, its paging, and scripts.
const list = await get('https://www.msa.gov.cn/94df14ce1110415da44e67593e76619f/index.jhtml');
const b = list.body || '';
out.listPaging = {
  status: list.status,
  around: [...b.matchAll(/(下一页|尾页|末页|page|Page|pageNo|pageIndex|totalPage|共\s*\d+)/g)].slice(0, 30).map((m) => b.slice(Math.max(0, m.index - 200), m.index + 200)),
  scripts: [...b.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[0].slice(0, 1500)).filter((s) => /page|ajax|url|list/i.test(s)).slice(0, 8),
  hrefs: [...new Set([...b.matchAll(/href\s*=\s*["']([^"']*index[_\d]*\.jhtml[^"']*)["']/gi)].map((m) => m[1]))].slice(0, 40),
};
for (const n of [2, 50, 400]) {
  const p = await get(`https://www.msa.gov.cn/94df14ce1110415da44e67593e76619f/index_${n}.jhtml`);
  const items = [...(p.body || '').matchAll(/<a\b[^>]*href\s*=\s*["']([^"']*\/article\/\d{4}\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].map((m) => text(m[2]));
  out[`listPage${n}`] = {status: p.status, final: p.final, count: items.length, first: items.slice(0, 3), last: items.slice(-3)};
}
// The national warnings section (航行警告 of the whole MSA), and the search.
const home = await get('https://www.msa.gov.cn/');
out.homeChannels = [...new Set([...(home.body || '').matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].map((m) => `${text(m[2]).slice(0, 30)} ${m[1]}`).filter((s) => /航|警|通告|安全|hxaq|搜索|search/i.test(s)))].slice(0, 60);
// One article: is there text and coordinates?
const art = await get('https://www.msa.gov.cn/html/cnmsa/hxaq/article/2026/d4c0409645a64d0d89bd1a3145498f00.html');
const t = text(art.body || '');
out.article = {status: art.status, text: t.slice(t.indexOf('沪航警') - 100, t.indexOf('沪航警') + 1200)};
// A military one if the list shows it: search the list text for 军事 or 实弾.
out.listMilitary = [...b.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([^<]*(?:军事|射击|演习|实弹)[^<]*)<\/a>/g)].map((m) => `${m[2]} ${m[1]}`).slice(0, 10);
// NGA: past HYDROPAC warnings.
for (const q of ['status=cancelled&navArea=P', 'status=all&navArea=P', 'navArea=P&msgYear=2024', 'status=cancelled&navArea=P&msgYear=2025&msgNumber=100']) {
  const r = await get(`https://msi.nga.mil/api/publications/broadcast-warn?output=json&${q}`);
  out[`nga ${q}`] = {status: r.status, error: r.error, length: r.length, head: (r.body || '').slice(0, 800)};
}
// Russia: other places for coastal and NAVAREA XIII warnings.
for (const u of ['https://mil.ru/', 'https://www.rosmorport.ru/', 'https://www.hydro-state.ru/', 'https://nsr.rosatom.ru/', 'https://www.morflot.gov.ru/', 'https://pmaport.ru/', 'https://www.mapm.ru/']) {
  const r = await get(u);
  out[`ru ${u}`] = {status: r.status, error: r.error, final: r.final, title: (r.body || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim().slice(0, 120),
    links: [...(r.body || '').matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].map((m) => `${text(m[2]).slice(0, 50)} ${m[1]}`).filter((s) => /ПРИП|НАВИП|навигац|предупрежд|Извещен|NAVAREA/i.test(s)).slice(0, 15)};
}
writeFileSync(process.argv[2], JSON.stringify(out, null, 1));
console.log(Object.keys(out).map((k) => `${k}: ${out[k].status ?? out[k].error ?? ''}`).join('\n'));
