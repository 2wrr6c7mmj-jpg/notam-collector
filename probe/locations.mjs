// 候補の地点を FAA が持っているかを数える（読み取りだけ）。結果は probe/locations.json。
import fs from 'node:fs';
import {RELAY_URL, faaRelayFetcher} from '../runtime/faa.mjs';
const codes = fs.readFileSync(new URL('./codes.txt', import.meta.url), 'utf8').trim().split(/\s+/);
const get = faaRelayFetcher(), out = {}; let failed = 0;
for (const code of codes) {
  const r = await (await get(RELAY_URL, {body: JSON.stringify({codes: [code]})})).json();
  if (r.error) { out[code] = {error: r.error}; if (++failed >= 6) break; }
  else { failed = 0; const t = r.features.map(f => { const c = f.properties?.coreNOTAMData || {}; const i = (c.notamTranslation || []).find(x => x.type === 'ICAO'); return {n: c.notam || {}, text: String(i?.formattedText || c.notam?.text || '')}; });
    out[code] = {count: t.length, items: t.map(x => ({loc: x.n.icaoLocation || x.n.location, fir: x.n.affectedFir, text: x.text}))}; }
  await new Promise(s => setTimeout(s, 2100));
}
fs.writeFileSync(new URL('./locations.json', import.meta.url), JSON.stringify(out));
console.log(JSON.stringify(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.error || v.count]))));
