// Rows of the similar-warnings index (README "Similar past warnings"): one
// small row per past warning that has a place on the map, kept by the cells
// of a grid its area touches, so that NOTAM Watch reads only the cells of the
// warning it opens and compares the areas there. The rows hold what the
// published data already shows (number, times, purpose, title, the start of
// the text, the source page and the area, rounded to 0.001 degree); kinds of
// activity are worked out by the site from the title and that text.
import {navShapes, classifyNavWarning} from '../site/lib/nav-warning.ts';

export const SCHEMA = 'notam-similar-1';
export const ROW_VERSION = 1;
// Areas up to 3 degrees across are kept in 1-degree cells, areas from 1.5
// degrees in 5-degree cells; the site reads one layer by the size of the
// warning it opens, so areas of very different sizes are not compared.
// Areas over 20 degrees across (whole FIRs) are left out.
export const LAYERS = {fine: {deg: 1, maxDim: 3}, wide: {deg: 5, minDim: 1.5}};
export const MAX_DIM = 20;
export const MAX_POINTS = 40;
export const EXCERPT = 240;
export const DOMAINS = ['aviation', 'maritime'];

const r3 = x => Math.round(x * 1000) / 1000;
const okLat = v => Number.isFinite(v) && v >= -90 && v <= 90;
const okLon = v => Number.isFinite(v) && v >= -180 && v <= 180;
const sec = t => (Number.isFinite(t) ? Math.round(t / 1000) : null);
const squeeze = s => String(s || '').replace(/\s+/g, ' ').trim();

/** Shapes as compact geometry: ['P'|'L'|'O', lat, lon, …] or ['C', lat, lon, radius m]. */
export function geometryOf(shapes) {
  const out = [];
  for (const s of Array.isArray(shapes) ? shapes : []) {
    if (!s || !Array.isArray(s.points) || !s.points.length) continue;
    // A Q-line centre stands for a whole FIR or aerodrome, not an area.
    if (s.kind === 'point' && s.approx) continue;
    let pts = s.points.filter(p => Array.isArray(p) && okLat(p[0]) && okLon(p[1])).map(([a, b]) => [r3(a), r3(b)]);
    if (pts.length !== s.points.length || !pts.length) continue;
    if (s.kind === 'circle') {
      if (!Number.isFinite(s.radius) || s.radius <= 0) continue;
      out.push(['C', pts[0][0], pts[0][1], Math.round(s.radius)]);
      continue;
    }
    const code = s.kind === 'polygon' ? 'P' : s.kind === 'line' ? 'L' : s.kind === 'point' ? 'O' : null;
    if (!code) continue;
    if (pts.length > MAX_POINTS) {
      const step = Math.ceil(pts.length / MAX_POINTS);
      pts = pts.filter((_, i) => i % step === 0 || i === pts.length - 1);
    }
    out.push([code, ...pts.flat()]);
  }
  return out;
}

/** [south, west, north, east] in degrees; null when it would cross 180 degrees. */
export function bboxOf(g) {
  let s = 90, w = 180, n = -90, e = -180;
  const add = (lat, lon, r = 0) => {
    const dLat = r / 111320, dLon = r / (111320 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
    s = Math.min(s, lat - dLat); n = Math.max(n, lat + dLat);
    w = Math.min(w, lon - dLon); e = Math.max(e, lon + dLon);
  };
  for (const x of g) {
    if (x[0] === 'C') add(x[1], x[2], x[3]);
    else for (let i = 1; i < x.length; i += 2) add(x[i], x[i + 1]);
  }
  if (!(n >= s) || !(e >= w) || e - w > 180 || w < -180 || e > 180) return null;
  return [r3(s), r3(w), r3(n), r3(e)];
}

/** Largest side in degrees of latitude (east-west scaled by the mean latitude). */
export function maxDimOf([s, w, n, e]) {
  return Math.max(n - s, (e - w) * Math.cos((((s + n) / 2) * Math.PI) / 180));
}

export function layersOf(bb) {
  const d = maxDimOf(bb);
  if (d > MAX_DIM) return [];
  const out = [];
  if (d <= LAYERS.fine.maxDim) out.push('fine');
  if (d >= LAYERS.wide.minDim) out.push('wide');
  return out;
}

/**
 * Keys "lat_lon" (south-west corner, whole degrees) of the cells a box covers.
 * A cell the box only touches at its north or east edge is left out: two
 * areas that share no cell interior cannot overlap.
 */
export function cellsOf([s, w, n, e], deg) {
  const out = [], la0 = Math.floor(s / deg) * deg, lo0 = Math.floor(w / deg) * deg;
  for (let la = la0; la < n || la === la0; la += deg)
    for (let lo = lo0; lo < e || lo === lo0; lo += deg) out.push(`${la}_${lo}`);
  return out;
}

const qCode = text => /Q\)\s*[A-Z]{4}\/Q([A-Z]{4})\//.exec(String(text || '').toUpperCase())?.[1] || null;
const replaced = text => /^\S+\s+NOTAMR\s+(\S+)/m.exec(String(text || ''))?.[1] || null;
export function eField(text) {
  const m = /(?:^|\s)E\)\s*([\s\S]*?)(?=\s+[FG]\)\s|\s*$)/.exec(String(text || ''));
  return squeeze(m?.[1]).slice(0, EXCERPT);
}

function finish(row) {
  if (!row.g.length) return null;
  const bb = bboxOf(row.g);
  if (!bb || !layersOf(bb).length) return null;
  return {...row, bb};
}

/** A compiled aviation item (history-compiled, or a recorded snapshot). */
export function aviationRow(item) {
  if (!item || typeof item.id !== 'string' || typeof item.location !== 'string') return null;
  if (!item.purpose || item.purpose === 'other' || item.cancelled) return null;
  if (/^\S+\s+NOTAMC\b/.test(String(item.text || ''))) return null;
  const a = sec(item.issued) ?? sec(item.start);
  if (a === null) return null;
  return finish({
    i: item.id,
    l: item.location,
    a,
    b: sec(item.start),
    e: item.permanent ? null : sec(item.end),
    p: item.purpose,
    q: qCode(item.text),
    r: replaced(item.text),
    t: squeeze(item.detail?.title).slice(0, 80),
    x: eField(item.text),
    g: geometryOf(item.shapes),
  });
}

/**
 * A compiled maritime item (a recorded snapshot's maritime.items). Without a
 * publication time, the row is dated by the first snapshot that listed it
 * (`seenAt`, ms), or its start if that is earlier.
 */
export function maritimeRow(item, seenAt = null) {
  if (!item || typeof item.id !== 'string' || item.cancelled) return null;
  const firstSeen = Number.isFinite(seenAt) ? (Number.isFinite(item.start) ? Math.min(seenAt, item.start) : seenAt) : item.start;
  const a = sec(item.issued) ?? sec(firstSeen);
  if (a === null) return null;
  return finish({
    i: item.id,
    l: item.sourceId || item.sourceCountry || '',
    c: item.sourceCountry || '',
    a,
    b: sec(item.start),
    e: item.permanent ? null : sec(item.end),
    p: item.purpose === 'firing' ? 'firing' : 'other',
    t: squeeze(item.title).slice(0, 80),
    x: squeeze(item.text).slice(0, EXCERPT),
    u: typeof item.sourceUrl === 'string' && /^https:\/\//.test(item.sourceUrl) ? item.sourceUrl : '',
    g: geometryOf(item.shapes),
  });
}

/** A row of the history-navwarn branch (China MSA, read from its article). */
export function navwarnRow(raw) {
  if (!raw || raw.status !== 'read' || raw.kind !== 'notice' || typeof raw.text !== 'string') return null;
  const epoch = Number.isFinite(raw.publication?.epoch)
    ? raw.publication.epoch
    : /^\d{4}-\d{2}-\d{2}$/.test(raw.publication?.date || raw.listDate || '')
      ? Date.parse(`${raw.publication?.date || raw.listDate}T00:00:00+08:00`)
      : NaN;
  const a = sec(epoch);
  if (a === null) return null;
  const title = squeeze(raw.title || raw.listTitle);
  const id = raw.ownId || /—\s*([^—\s]+)$/.exec(title)?.[1] || raw.url;
  return finish({
    i: id,
    l: raw.bureau || '',
    c: 'CN',
    a,
    b: null,
    e: null,
    p: classifyNavWarning(`${title} ${raw.text}`) === 'firing' ? 'firing' : 'other',
    t: title.slice(0, 80),
    x: squeeze(raw.text).slice(0, EXCERPT),
    u: typeof raw.url === 'string' && /^https:\/\//.test(raw.url) ? raw.url : '',
    g: geometryOf(navShapes(raw.text, true)),
  });
}

export const rowKey = (domain, r) => (domain === 'aviation' ? `${r.l}|${r.i}` : `${r.c}|${r.i}`);
const latin = id => /^[A-Z]{2,4}\s*\d+\/\d{2,4}$/i.test(String(id));
const sameBox = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 0.02);

/**
 * Keeps the first row of each warning (inputs come newest source first) and
 * drops a China MSA English copy (SH28/26) when its bureau published a Chinese
 * warning (沪航警…) of the same area within three days.
 */
export function dedupe(domain, rows) {
  const seen = new Set(), out = [];
  for (const r of rows) {
    const k = rowKey(domain, r);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  if (domain !== 'maritime') return out;
  const byBureau = new Map();
  for (const r of out) if (r.c === 'CN' && !latin(r.i)) (byBureau.get(r.l) || byBureau.set(r.l, []).get(r.l)).push(r);
  return out.filter(r => !(r.c === 'CN' && latin(r.i) && (byBureau.get(r.l) || []).some(o => Math.abs(o.a - r.a) <= 3 * 86400 && sameBox(o.bb, r.bb))));
}

const order = (domain, a, b) => b.a - a.a || (rowKey(domain, a) < rowKey(domain, b) ? -1 : rowKey(domain, a) > rowKey(domain, b) ? 1 : 0);

/**
 * Splits the rows at `frozenBefore` (seconds) and puts each in the cells of
 * its layers: earlier rows in `cells`, later rows in `live` (the same keys,
 * "<layer>/<lat>_<lon>"), so a day's new rows rewrite only the live cells
 * they fall in. Each list newest first.
 */
export function partition(domain, rows, frozenBefore) {
  const cells = new Map(), live = new Map();
  for (const r of rows) {
    const into = r.a >= frozenBefore ? live : cells;
    for (const layer of layersOf(r.bb))
      for (const c of cellsOf(r.bb, LAYERS[layer].deg)) {
        const k = `${layer}/${c}`;
        (into.get(k) || into.set(k, []).get(k)).push(r);
      }
  }
  for (const m of [cells, live]) for (const list of m.values()) list.sort((a, b) => order(domain, a, b));
  return {cells, live};
}

/** First instant (UTC) of the month of `now`. */
export const monthStart = now => Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);
