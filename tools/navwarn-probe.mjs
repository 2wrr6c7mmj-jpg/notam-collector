// Read-only probe: do Chinese and Russian navigational-warning sites answer
// from GitHub Actions, and where are their past warnings? Writes a JSON report.
import {writeFileSync} from 'node:fs';
const UA = 'notam-archive';
const START = [
  'https://www.msa.gov.cn/robots.txt',
  'https://www.msa.gov.cn/',
  'https://en.msa.gov.cn/',
  'https://structure.mil.ru/robots.txt',
  'https://structure.mil.ru/structure/forces/hydrographic.htm',
  'https://structure.mil.ru/structure/forces/hydrographic/info/notices.htm',
  'https://function.mil.ru/',
  'https://gunio.mil.ru/',
];
const WORDS = /航行警告|航行通告|航行警告通告|航警|Navigation(al)? Warning|NAVAREA|ПРИП|НАВИП|НАВАРЕА|Навигационн|предупрежд|Извещени/i;
const out = [];
const seen = new Set();
const text = (h) => h.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
async function get(url) {
  if (seen.has(url)) return null;
  seen.add(url);
  const r = {url};
  try {
    const res = await fetch(url, {headers: {'user-agent': UA, 'accept-language': 'zh-CN,ru;q=0.8,en;q=0.5'}, redirect: 'follow', signal: AbortSignal.timeout(25000)});
    r.status = res.status; r.final = res.url; r.type = res.headers.get('content-type');
    const body = await res.text();
    r.length = body.length;
    r.title = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim().slice(0, 200);
    r.links = [...body.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)]
      .map((m) => ({href: new URL(m[1], res.url).href, text: text(m[2]).slice(0, 80)}))
      .filter((l) => WORDS.test(l.text) || WORDS.test(decodeURIComponent(l.href)))
      .slice(0, 40);
    r.text = text(body).slice(0, url.endsWith('robots.txt') ? 3000 : 1500);
    r.forms = [...body.matchAll(/<form\b[^>]*>/gi)].map((m) => m[0].slice(0, 200)).slice(0, 5);
    r.apis = [...new Set([...body.matchAll(/["'](\/[^"'\s]*(?:\.do|\/api\/|ajax|list|query)[^"'\s]*)["']/gi)].map((m) => m[1]))].slice(0, 40);
  } catch (e) { r.error = String(e.cause?.code || e.message); }
  out.push(r);
  await new Promise((s) => setTimeout(s, 3000));
  return r;
}
for (const u of START) {
  const r = await get(u);
  for (const l of r?.links || []) {
    if (seen.size > 60) break;
    const r2 = await get(l.href);
    for (const l2 of (r2?.links || []).slice(0, 6)) { if (seen.size > 60) break; await get(l2.href); }
  }
}
writeFileSync(process.argv[2], JSON.stringify(out, null, 1));
for (const r of out) console.log(`${r.status ?? r.error} ${r.url} ${r.title ?? ''} links=${r.links?.length ?? 0}`);
