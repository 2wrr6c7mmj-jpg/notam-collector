// NOTAM Watch の区域の描き方の不変条件（I1〜I5）。正解の要らない確かめで、外れは「候補」。
// 設計：2部「正解と採点」（2026-12-03）§3。対象は snapshot の aviation.items（航空NOTAM）。
//
//   I1  E 欄に 3 点以上の座標があるのに、描いたのは Q 行の概略だけ（または何も描かない）
//   I2  描いた区域の重心が Q 行の円の中心から（半径＋max(50 km, 半径)）以上離れる
//   I3  空域名から描いた区域の重心が Q 行の円の外（取り違えの疑い）
//   I4  多角形の自己交差・面積 0・頂点 2 個以下
//   I5  番号付きの区域の数と描いた区域の数の食い違い
//
// 試験の対象のコード（parseNotice など）は使わず、原文と公開の shapes だけから独立に判定する。
// Q 行の半径が 999（900 NM 以上）のものと、Q 行の座標が無いものは I2・I3 を判定しない。

const EARTH_KM = 6371.0088;
const NM_KM = 1.852;
const MAX_Q_RADIUS_NM = 900;

/** E 欄（E) から F)・G)（高さの欄）の前まで）。無ければ空。「(ABM TWY G)」のような括弧は区切りとしない。 */
export function eField(text = '') {
  const m = String(text).match(/(?:^|\s)E\)\s*([\s\S]*?)(?=\s[FG]\)\s*(?:SFC|GND|UNL|FL\s*\d|\d)|$)/);
  return m ? m[1] : '';
}

// 351055N1380723E・484324N 1353230E・3505N13806E・345530.5N1351230.2E（数字の直後に続く N/S と E/W）。
const COORD = /(?<!\d)(\d{2})(\d{2})(\d{2}(?:\.\d+)?)?\s?([NS])\s?(\d{3})(\d{2})(\d{2}(?:\.\d+)?)?([EW])(?![A-Z0-9])/g;

/** 文字列の中の座標（緯度・経度の度）。同じ点は 1 回だけ。 */
export function coordinates(text = '') {
  const out = [], seen = new Set();
  for (const m of String(text).matchAll(COORD)) {
    const lat = (+m[1] + +m[2] / 60 + (m[3] ? +m[3] / 3600 : 0)) * (m[4] === 'S' ? -1 : 1);
    const lon = (+m[5] + +m[6] / 60 + (m[7] ? +m[7] / 3600 : 0)) * (m[8] === 'W' ? -1 : 1);
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const key = `${lat.toFixed(5)},${lon.toFixed(5)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push([lat, lon]);
  }
  return out;
}

/** Q 行の中心と半径（km）。座標が無ければ null。 */
export function qCircle(text = '') {
  const m = String(text).match(/Q\)\s*[A-Z]{4}\/Q[A-Z]{4}\/[^\n]*?(\d{2})(\d{2})([NS])\s*(\d{3})(\d{2})([EW])(\d{3})(?=\s|$)/);
  if (!m) return null;
  const lat = (+m[1] + +m[2] / 60) * (m[3] === 'S' ? -1 : 1);
  const lon = (+m[4] + +m[5] / 60) * (m[6] === 'W' ? -1 : 1);
  return {center: [lat, lon], radiusNm: +m[7], radiusKm: +m[7] * NM_KM};
}

export function distanceKm([lat1, lon1], [lat2, lon2]) {
  const r = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * r / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lon2 - lon1) * r / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

const isRing = pts => pts.length > 1 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1];
const openRing = pts => (isRing(pts) ? pts.slice(0, -1) : pts);

/** 図形の代表点（多角形・線は頂点の平均、円・点は中心）。経度は 180 度をまたぐときだけ寄せる。 */
export function shapeCentroid(shape) {
  const pts = shape.kind === 'polygon' ? openRing(shape.points || []) : shape.points || [];
  if (!pts.length) return null;
  return meanPoint(pts);
}
function meanPoint(pts) {
  const lons = pts.map(p => p[1]);
  const wrap = Math.max(...lons) - Math.min(...lons) > 180;
  let lat = 0, lon = 0;
  for (const [a, b] of pts) { lat += a; lon += wrap && b < 0 ? b + 360 : b; }
  lon /= pts.length;
  if (lon > 180) lon -= 360;
  return [lat / pts.length, lon];
}

/** Q 行の概略（Q 行の中心点・Q 行の照合用の円）。 */
export const isQApprox = shape => !!shape.approx || !!shape.qReference;
/** 活動の場所ではない参照位置（除外範囲などの点）。 */
const isReference = shape => typeof shape.sourceReference === 'string' && shape.sourceReference.includes('参照位置');
/** 描いた区域（Q 行の概略と参照位置を除く）。 */
export const drawnShapes = item => (item.shapes || []).filter(s => !isQApprox(s) && !isReference(s));
/** 空域名から描いた区域か（公開の shapes には名前の印が無いので、項目の注記で見る）。 */
export const isNamed = item =>
  (item.shapes || []).some(s => s.provenance === 'named') || (item.warnings || []).some(w => /空域名から照合/.test(w));

function farthest(shapes, centre) {
  let best = null;
  shapes.forEach((s, index) => {
    const c = shapeCentroid(s);
    if (!c) return;
    const d = distanceKm(c, centre);
    if (!best || d > best.d) best = {d, index};
  });
  return best;
}

// 平面の外積で見た自己交差（隣り合う辺と共有の端点は除く）。
export function selfIntersects(points) {
  const ring = isRing(points) ? points : [...points, points[0]];
  if (ring.length < 5) return false;
  const orient = (a, b, c) => (b[1] - a[1]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[1] - a[1]);
  const opposite = (x, y) => (x > 1e-12 && y < -1e-12) || (x < -1e-12 && y > 1e-12);
  for (let i = 0; i < ring.length - 1; i++)
    for (let j = i + 2; j < ring.length - 1; j++) {
      if (i === 0 && j === ring.length - 2) continue;
      const [a, b, c, d] = [ring[i], ring[i + 1], ring[j], ring[j + 1]];
      if (opposite(orient(a, b, c), orient(a, b, d)) && opposite(orient(c, d, a), orient(c, d, b))) return true;
    }
  return false;
}
/** 多角形の面積（km²、平面近似）。 */
export function areaKm2(points) {
  const pts = openRing(points);
  if (pts.length < 3) return 0;
  const lat0 = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const kx = (Math.PI / 180) * EARTH_KM * Math.cos(lat0 * Math.PI / 180), ky = (Math.PI / 180) * EARTH_KM;
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const [y1, x1] = pts[i], [y2, x2] = pts[(i + 1) % pts.length];
    s += x1 * kx * y2 * ky - x2 * kx * y1 * ky;
  }
  return Math.abs(s) / 2;
}
const uniqueCount = pts => new Set(openRing(pts).map(p => `${p[0].toFixed(7)},${p[1].toFixed(7)}`)).size;

// 番号付きの区域：「(1)」「1.」「AREA 1」「AREA A」の印から次の印までに、3 点以上の座標、帯（EITHER SIDE）の 2 点以上、
// または座標と半径のあるもの。印は本文に最初に現れた形だけを使う（「(1)」の下の「1.」の除外範囲などを数えない）。
const MARKS = [
  {style: 'paren', re: /(?:^|[\s,;:])\(\s*(\d{1,2})\s*\)/g},
  {style: 'dot', re: /(?:^|[\s,;:])(\d{1,2})[.)](?=\s|[A-Z])/g},
  {style: 'area', re: /(?:^|[\s,;:])AREA\s+([A-Z]|\d{1,2})\b(?!\s*(?:KM|NM|M)\b)/g},
];
export function numberedAreas(text) {
  return numbering(text).areas;
}
/** 番号付きの区域と、印の形が 2 種類以上あるか（入れ子。高度別の小区域や除外範囲が下にある）。 */
export function numbering(text) {
  const found = MARKS.map(({style, re}) => ({style, marks: [...text.matchAll(re)].map(m => ({at: m.index, label: m[1]}))}))
    .filter(x => x.marks.length);
  if (!found.length) return {areas: [], nested: false};
  found.sort((a, b) => a.marks[0].at - b.marks[0].at);
  const {marks} = found[0];
  const areas = [];
  marks.forEach((mark, i) => {
    const seg = text.slice(mark.at, i + 1 < marks.length ? marks[i + 1].at : text.length);
    // 備考の参照線（RMK、REFERENCE LINE）は区域ではない。
    if (/^\W*\S+\s*RMK\b|\bREFERENCE\s+LINE\b/.test(seg)) return;
    const n = coordinates(seg).length;
    if (n >= 3 || (n >= 2 && /\bEITHER\s+SIDE\b/.test(seg))
      || (n >= 1 && /\bRADIUS\b|\bCIRCLE\b|\bCENT(?:ER|RE)D?\b/.test(seg))) areas.push(mark.label);
  });
  return {areas: [...new Set(areas)], nested: found.length > 1};
}

/** E) から本文の終わりまで（F)・G) の行を除く。E 欄の途中に F)・G) が入る原文があるため）。 */
function bodyFromE(text = '') {
  const at = String(text).search(/(?:^|\s)E\)/);
  if (at < 0) return '';
  return String(text).slice(at).replace(/(?:^|\s)[FG]\)\s*(?:SFC|GND|UNL|FL\s*\d+|\d+\s*(?:FT|M)?)(?:\s+(?:AMSL|AGL|MSL))?/g, ' ');
}

/** 1 件の項目の外れ（I1〜I5 のうち当たったもの）と、その根拠。 */
export function checkItem(item) {
  const hits = [];
  if (item.cancelled) return hits;
  const e = eField(item.text);
  const coords = coordinates(e);
  const shapes = item.shapes || [];
  const drawn = drawnShapes(item);
  const q = qCircle(item.text);

  if (coords.length >= 3 && !drawn.length)
    hits.push({check: 'I1', detail: `E 欄の座標 ${coords.length} 点、描いたのは ${shapes.length ? 'Q 行の概略だけ' : '無し'}`});

  const usableQ = q && q.radiusNm < MAX_Q_RADIUS_NM;
  // 区域ごとの重心のうち、Q 行の中心から最も遠いもので見る（1 つだけ離れた区域も拾う）。
  const far = usableQ ? farthest(drawn, q.center) : null;
  if (far) {
    const {d, index} = far, where = drawn.length > 1 ? `区域 #${index} の` : '';
    if (d >= q.radiusKm + Math.max(50, q.radiusKm))
      hits.push({check: 'I2', detail: `${where}重心が Q 行の中心から ${Math.round(d)} km（半径 ${Math.round(q.radiusKm)} km）`});
    // Q 行の座標は分単位（最大 約 1.3 km の丸め）なので 2 km の余裕を持たせる。
    if (isNamed(item) && d > q.radiusKm + 2)
      hits.push({check: 'I3', detail: `空域名の${where}重心が Q 行の円の外（中心から ${Math.round(d)} km、半径 ${Math.round(q.radiusKm)} km）`});
  }

  const bad = [];
  shapes.forEach((s, i) => {
    if (s.kind !== 'polygon') return;
    const pts = s.points || [];
    if (uniqueCount(pts) <= 2) bad.push(`#${i} 頂点 ${uniqueCount(pts)} 個`);
    else if (areaKm2(pts) < 1e-6) bad.push(`#${i} 面積 0`);
    else if (selfIntersects(pts)) bad.push(`#${i} 自己交差`);
  });
  if (bad.length) hits.push({check: 'I4', detail: bad.join('、')});

  // 描いた区域が足りないものは常に、多いものは除外・包含の記載（EXC・INCLUDE など）と入れ子の番号が無いときだけ数える。
  const body = bodyFromE(item.text);
  const {areas: numbered, nested} = numbering(body);
  if (numbered.length >= 2 && drawn.length) {
    const areas = drawn.filter(s => s.kind !== 'point').length;
    const carveOut = /\b(?:EXC|EXCL|EXCLUD(?:E|ES|ED|ING)|EXCEPT|INCLUDE|INCLUDING)\b/.test(body);
    if (areas < numbered.length || (areas > numbered.length && !carveOut && !nested))
      hits.push({check: 'I5', detail: `番号付きの区域 ${numbered.length}（${numbered.join(',')}）、描いた区域 ${areas}`});
  }
  return hits;
}

export const AREA_CHECKS = ['I1', 'I2', 'I3', 'I4', 'I5'];
