// Record published snapshots into an append-only directory tree (the
// `archive` branch) and read them back.
//
//   v1/latest.json                               newest point (rewritten each record)
//   v1/index/YYYY/MM/DD.json                     points built that UTC day
//   v1/months/YYYY/MM.json                       points built that UTC month, one row each (rows only added)
//   v1/site-legacy.json                          `site` of the points recorded before points kept it (written once)
//   v1/points/YYYY/MM/DD/HHMMSSZ-<sha16>.json    one point = one snapshot
//   v1/entries/YYYY/MM/DD/HHMMSSZ-{new,merged,base-<group>}-<hash16>.ndjson.gz
//
// Only latest.json, the day indexes and the month indexes are rewritten (the
// indexes only gain rows at the end); point and entry files are written
// once and never changed. A point lists every entry file it needs, so reading
// one snapshot takes its point file (and the day's full point its changes
// are based on, if any) plus those entry files.
//
// Each element (a notice, a source listing, the frame around them) is stored
// once by content. An element that changed since the previous point is
// stored as a patch against its previous version when that is shorter, in
// chains of at most MAX_CHAIN. Each point that has anything new adds one
// "new" file. When a point would need more than MAX_FILES of those, the ones
// with the fewest used bytes (mostly expired notices) are merged into one
// "merged" file holding only the lines still used. When unused bytes
// outweigh used ones, everything is written into fresh base files (one per
// group). This keeps both the files per point and the bytes per year small.
//
// A reader that shows one tab fetches only the files holding that tab's
// lines. New and merged files mix every group, so a group whose notices turn
// over fast would make its tab fetch ever more of them. A group's base file
// is therefore also rewritten on its own, once the files a reader of that
// group has to fetch outweigh readFactor times that base file.
import {createHash} from 'node:crypto';
import {gzipSync, gunzipSync} from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import {
  FORMAT,
  SECTION_NAMES,
  assemble,
  assembleSection,
  applyPatch,
  decompose,
  diff,
  diffRefs,
  encodeRefs,
  entryLines,
  monthPathOf,
  monthText,
  pointPathOf,
  pointRefs,
  sectionKeys,
  sectionText,
  stampOf,
} from './format.mjs';

// Small arrays (aviation.statuses, maritime.integration.merges, ...) stay in
// the frame, which is itself patched from point to point.
export const POOLED_PATHS = [
  'aviation.items',
  'maritime.items',
  'maritime.sources',
  'maritime.integration.items',
  'msil.items',
];
export const ROOT = 'v1';
export const BASE_TIER = 99;
export const DEFAULTS = {maxFiles: 24, deadRatio: 1, patchRatio: 0.8, maxChain: 12, readFactor: 2, readFloor: 131072};
const FRAME_KEY = '$frame';
/** The pooled arrays each tab of the site shows; every tab also needs the frame. */
export const TABS = {
  aviation: ['aviation.items'],
  maritime: ['maritime.items', 'maritime.sources', 'maritime.integration.items', 'msil.items'],
};

const sha256 = data => createHash('sha256').update(data).digest('hex');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
/** Paths read from the archive's own files: plain relative paths only. */
export const safePath = rel =>
  typeof rel === 'string' && /^[\w./-]+$/.test(rel) && !rel.startsWith('/') && !rel.split('/').includes('..');
export function inArchive(dir, rel) {
  if (!safePath(rel)) throw new Error(`unexpected path in the archive: ${rel}`);
  return path.join(dir, ROOT, rel);
}
// Points and entry files are written once: `once` refuses to replace a file.
function writeFile(file, data, {once = false} = {}) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, data, once ? {flag: 'wx'} : {});
}
const stamp = stampOf;

/** Load one entry file listed by a point, checking its hash. */
export function loadEntryFile(dir, file) {
  const packed = fs.readFileSync(inArchive(dir, file.name));
  if (sha256(packed) !== file.sha256) throw new Error(`${file.name}: sha256 does not match`);
  const lines = entryLines(gunzipSync(packed).toString('utf8'));
  if (file.lines !== undefined && lines.length !== file.lines)
    throw new Error(`${file.name}: line count does not match`);
  return {name: file.name, lines};
}

export function readPoint(dir, pointPath) {
  return readJson(inArchive(dir, pointPath));
}

/** Rebuild the exact snapshot bytes of a point; throws unless the SHA-256 matches. */
export function rebuild(dir, pointPath) {
  const point = readPoint(dir, pointPath);
  const files = point.files.map(file => loadEntryFile(dir, file));
  const keyframe = point.delta ? readPoint(dir, point.delta.from) : null;
  const bytes = Buffer.from(assemble(point, files, keyframe), 'utf8');
  if (bytes.byteLength !== point.byteLength || sha256(bytes) !== point.sha256)
    throw new Error(`${pointPath}: rebuilt snapshot does not match its sha256`);
  return {point, bytes};
}

export function latest(dir) {
  const file = path.join(dir, ROOT, 'latest.json');
  return fs.existsSync(file) ? readJson(file) : null;
}

/** Points of the UTC day of `iso` (from the day index), oldest first. */
export function dayIndex(dir, iso) {
  const file = path.join(dir, ROOT, 'index', `${stamp(iso).day}.json`);
  return fs.existsSync(file) ? readJson(file).points : [];
}

/** The point showing at time `iso`: the newest one built at or before it. */
export function pointAt(dir, iso, maxDays = 62) {
  const t = Date.parse(iso);
  for (let back = 0; back <= maxDays; back++) {
    const day = new Date(t - back * 86400000).toISOString();
    const found = dayIndex(dir, day).filter(p => Date.parse(p.buildAt) <= t);
    if (found.length) return found.at(-1);
  }
  return null;
}

export function pointBySha(dir, sha) {
  const top = latest(dir);
  if (top?.sha256 === sha) return top;
  const index = path.join(dir, ROOT, 'index');
  if (!fs.existsSync(index)) return null;
  const days = fs
    .readdirSync(index, {recursive: true})
    .filter(f => f.endsWith('.json'))
    .sort()
    .reverse();
  for (const day of days) {
    const hit = readJson(path.join(index, day)).points.find(p => p.sha256 === sha);
    if (hit) return hit;
  }
  return null;
}

/** Base files are split by group: aviation, maritime, MSIL, and the rest. */
export function groupOf(poolPath) {
  if (poolPath === null) return 'meta';
  if (poolPath.startsWith('aviation.')) return 'aviation';
  if (poolPath === 'maritime.items') return 'maritime';
  if (poolPath === 'maritime.integration.items' || poolPath === 'msil.items') return 'msil';
  return 'meta';
}

const elementKey = (poolPath, text, position) => {
  try {
    const o = JSON.parse(text);
    const id = o && typeof o === 'object' ? (o.id ?? o.identity ?? o.sourceId ?? o.code ?? o.msilIdentity) : undefined;
    if (typeof id === 'string' || typeof id === 'number') return `${poolPath}\n${id}`;
  } catch {
    /* fall through */
  }
  return `${poolPath}\n#${position}`;
};

const pack = lines => gzipSync(Buffer.from(lines.map(l => l + '\n').join(''), 'utf8'), {level: 9});
const isPatch = line => line.startsWith('~');
const patchOf = line => JSON.parse(line.slice(1));
/** [file index, line] of the base of the patch at files[fi]; "f": "" names the patch's own file. */
const baseOf = (files, fi, line) => {
  const {f, l} = patchOf(line);
  return [f === '' ? fi : files.findIndex(x => x.name === f), l];
};

/** Element texts by (file, line), patches applied; cached by file name. */
function texts() {
  const cache = new Map();
  const at = (files, fi, li) => {
    const file = files[fi];
    let memo = cache.get(file.name);
    if (!memo) cache.set(file.name, (memo = new Map()));
    if (memo.has(li)) return memo.get(li);
    let t = file.lines[li];
    if (t === undefined) throw new Error(`missing entry ${file.name}:${li}`);
    if (isPatch(t)) {
      const [bi, bl] = baseOf(files, fi, t);
      t = JSON.stringify(applyPatch(JSON.parse(at(files, bi, bl)), patchOf(t).p));
    }
    memo.set(li, t);
    return t;
  };
  return at;
}

/** Which lines of which files the refs use, counting the bases of used patches. */
function usage(files, refs) {
  const used = files.map(() => new Set());
  const mark = (fi, li) => {
    if (used[fi].has(li)) return;
    used[fi].add(li);
    const line = files[fi].lines[li];
    if (isPatch(line)) mark(...baseOf(files, fi, line));
  };
  for (let i = 0; i < refs.length; i += 2) mark(refs[i], refs[i + 1]);
  return used;
}

/**
 * Move lines into one new file (appended to files) and repoint refs.
 * With `chosen` (a set of file indices): every used line in those files
 * moves. A patch chain that passes through a chosen file moves with it, down
 * to its last link in a chosen file; moved patches name moved bases as ""
 * (the same file), so no used patch depends on a merged file.
 * With `want` (a set of ref positions, chosen = null): those refs move and
 * every patch among them is written out in full (a new base file).
 */
function mergeFiles(files, refs, chosen, create, textAt, want = null) {
  const lines = [],
    placed = new Map(),
    next = refs.slice();
  const put = (key, line) => {
    lines.push(line);
    placed.set(key, lines.length - 1);
    return lines.length - 1;
  };
  for (let i = 0; i < refs.length; i += 2) {
    const fi = refs[i],
      li = refs[i + 1];
    const key = `${fi}\n${li}`;
    if (want) {
      if (!want.has(i)) continue;
      next[i + 1] = placed.has(key) ? placed.get(key) : put(key, textAt(files, fi, li));
    } else {
      // The chain from this line down to its full version.
      const chain = [[fi, li]];
      for (let line = files[fi].lines[li]; isPatch(line); ) {
        const base = baseOf(files, chain.at(-1)[0], line);
        chain.push(base);
        line = files[base[0]].lines[base[1]];
      }
      let deepest = -1;
      chain.forEach(([f], k) => chosen.has(f) && (deepest = k));
      if (deepest < 0) continue;
      // Place the deepest link first, so each moved patch can name its moved base.
      for (let k = deepest; k >= 0; k--) {
        const [f, l] = chain[k];
        const own = `${f}\n${l}`;
        if (placed.has(own)) continue;
        let line = files[f].lines[l];
        if (isPatch(line)) {
          const {p} = patchOf(line);
          const [bf, bl] = chain[k + 1];
          line =
            k + 1 <= deepest
              ? '~' + JSON.stringify({f: '', l: placed.get(`${bf}\n${bl}`), p})
              : '~' + JSON.stringify({f: files[bf].name, l: bl, p});
        }
        put(own, line);
      }
      next[i + 1] = placed.get(key);
    }
    next[i] = files.length;
  }
  return {files: [...files, create(lines)], refs: next};
}

/**
 * What a reader showing each tab fetches for a point: the entry files holding
 * the frame, the tab's pooled arrays and the bases of their patches.
 * `files` carry their lines; `listed` is the point's file list (sizes).
 */
export function tabReads(point, files, pools, listed = point.files) {
  const out = {};
  for (const [tab, paths] of Object.entries(TABS)) {
    const refs = point.raw ? [...point.raw] : [...point.frame];
    for (const {path: poolPath, flat} of pools) if (paths.includes(poolPath)) for (const n of flat) refs.push(n);
    const used = usage(files, refs);
    out[tab] = {files: 0, bytes: 0};
    used.forEach((lines, fi) => {
      if (!lines.size) return;
      out[tab].files++;
      out[tab].bytes += listed[fi].bytes;
    });
  }
  return out;
}

/** Drop files no ref uses; renumber refs. */
function dropUnused(files, refs) {
  const used = usage(files, refs);
  const keep = files.map((_, i) => used[i].size > 0);
  const renumber = [];
  let n = 0;
  keep.forEach((k, i) => (renumber[i] = k ? n++ : -1));
  for (let i = 0; i < refs.length; i += 2) refs[i] = renumber[refs[i]];
  return files.filter((_, i) => keep[i]);
}

// ---------------------------------------------------------------------------
// What the site published beside the snapshot (`site` of a point), and the
// month indexes a reader picks a point from.

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The values the site's manifest gives beside the snapshot, computed from the
 * snapshot text: counts, the maritime source set (maritimeContract), and per
 * tab the bytes the site serves for it (sections: name, keys, decodedSha256,
 * decodedByteLength). sections is null when the snapshot lacks a tab (the site
 * then publishes none).
 */
export function siteOf(text) {
  const root = JSON.parse(text);
  const facts = {};
  if (Array.isArray(root?.aviation?.items) && Array.isArray(root?.maritime?.items))
    facts.counts = {aviation: root.aviation.items.length, maritime: root.maritime.items.length};
  if (root && Object.hasOwn(root, 'maritimeContract')) facts.maritimeContract = root.maritimeContract;
  facts.sections = SECTION_NAMES.every(name => root && Object.hasOwn(root, name))
    ? SECTION_NAMES.map(name => {
        const bytes = Buffer.from(sectionText(text, name), 'utf8');
        return {
          name,
          keys: sectionKeys(text, name),
          decodedSha256: sha256(bytes),
          decodedByteLength: bytes.byteLength,
        };
      })
    : null;
  return facts;
}

/** The parts of manifest.sections a point keeps (the decoded bytes; not the gzip file). */
const publishedSections = manifest =>
  Array.isArray(manifest?.sections?.parts)
    ? manifest.sections.parts.map(({name, keys, decodedSha256, decodedByteLength}) => ({
        name,
        keys,
        decodedSha256,
        decodedByteLength,
      }))
    : undefined;

/**
 * Compare the values the manifest published with the computed ones.
 * Returns {site, differs}: site holds every value the manifest has, and only
 * when each one equals the computed value (else null); differs names the
 * values that do not. `built`: the sections as a reader builds them from the
 * archive, which must agree too.
 *
 * Every point a reader may open needs sections to check its tab against.
 * When the manifest has none (an older build, or the site could not make
 * them), the sections computed from the snapshot are kept, provided the
 * archive builds the same; `sectionsFrom` says where they come from:
 * "manifest" (published, and equal) or "snapshot" (computed from the
 * snapshot whose SHA-256 the manifest published, by the site's rule).
 */
export function checkSite(manifest, facts, built = null) {
  const site = {},
    differs = [];
  const take = (key, published, computed) => {
    if (published === undefined) return;
    if (computed !== undefined && computed !== null && sameJson(published, computed)) site[key] = computed;
    else differs.push(key);
  };
  take('counts', manifest.counts, facts.counts);
  take('maritimeContract', manifest.maritimeContract, facts.maritimeContract);
  const published = publishedSections(manifest);
  if (published !== undefined) {
    take('sections', published, facts.sections);
    if (site.sections) site.sectionsFrom = 'manifest';
  } else if (facts.sections && built) {
    site.sections = facts.sections;
    site.sectionsFrom = 'snapshot';
  }
  if (site.sections && !(built && sameJson(built, site.sections))) {
    delete site.sections;
    delete site.sectionsFrom;
    differs.push('sections built from the archive');
  }
  return {site: differs.length || !Object.keys(site).length ? null : site, differs};
}

/** Each tab of a point as a reader builds it from the archive: [{name, keys, decodedSha256, decodedByteLength}]. */
export function builtSections(point, files, keyframe) {
  return SECTION_NAMES.map(name => {
    const text = assembleSection(point, files, keyframe, name);
    const bytes = Buffer.from(text, 'utf8');
    return {name, keys: sectionKeys(text, name), decodedSha256: sha256(bytes), decodedByteLength: bytes.byteLength};
  });
}

const DAY_FILE = /^\d{4}\/\d{2}\/\d{2}\.json$/;
/** Day index files (relative to v1/index), oldest first. */
function dayFiles(dir, month = null) {
  const base = path.join(dir, ROOT, 'index', ...(month ? month.split('/') : []));
  if (!fs.existsSync(base)) return [];
  return fs
    .readdirSync(base, {recursive: true})
    .map(f => (month ? `${month}/${f}` : f).split(path.sep).join('/'))
    .filter(f => DAY_FILE.test(f))
    .sort();
}

/** Rows of the month index of `iso` ([buildAt, sha16], oldest first); [] when there is none. */
export function monthIndex(dir, iso) {
  const file = path.join(dir, ROOT, monthPathOf(iso));
  return fs.existsSync(file) ? readJson(file).points : [];
}

/**
 * Bring the month index of `iso` up to date from that month's day indexes.
 * Rows are only added at the end: those built after the last row there.
 */
export function updateMonth(dir, iso) {
  const file = path.join(dir, ROOT, monthPathOf(iso));
  const rows = monthIndex(dir, iso);
  const last = rows.length ? Date.parse(rows.at(-1)[0]) : -Infinity;
  for (const day of dayFiles(dir, stamp(iso).month))
    for (const p of readJson(path.join(dir, ROOT, 'index', day)).points) {
      // A reader finds the point file from the row alone.
      if (p.point !== pointPathOf(p.buildAt, p.sha256)) throw new Error(`${p.point}: not where its row points`);
      if (Date.parse(p.buildAt) > last) rows.push([p.buildAt, p.sha256.slice(0, 16)]);
    }
  writeFile(file, monthText(rows));
  return rows;
}

/** Build time of the oldest point: carried in latest.json, else from the oldest day index. */
function firstBuildAt(dir, top, fallback) {
  if (top?.firstBuildAt) return top.firstBuildAt;
  const first = dayFiles(dir)[0];
  return (first && readJson(path.join(dir, ROOT, 'index', first)).points[0]?.buildAt) || fallback;
}

export const SITE_LEGACY = 'site-legacy.json';

/**
 * `site` of every point (from the day indexes) whose point file has no sections:
 * computed from the rebuilt snapshot, and the tabs also built from the
 * archive as a reader does; both must agree. `manifests` (by sha256): the
 * manifests published for some of them; their values must agree too, and
 * those points are marked "from": "manifest" (else "snapshot"). `build`
 * stands in for builtSections (tests).
 */
export function legacySites(dir, manifests = new Map(), log = () => {}, {build = builtSections} = {}) {
  const out = [];
  for (const day of dayFiles(dir))
    for (const p of readJson(path.join(dir, ROOT, 'index', day)).points) {
      const {point, bytes} = rebuild(dir, p.point);
      if (point.site?.sections) continue;
      const facts = siteOf(bytes.toString('utf8'));
      const files = point.files.map(f => loadEntryFile(dir, f));
      const keyframe = point.delta ? readPoint(dir, point.delta.from) : null;
      const built = build(point, files, keyframe);
      if (!facts.sections || !sameJson(built, facts.sections))
        throw new Error(`${p.point}: the tabs built from the archive differ from the snapshot`);
      const manifest = manifests.get(point.sha256);
      let from = 'snapshot';
      if (manifest) {
        const {site, differs} = checkSite(manifest, facts, built);
        if (!site?.sections) throw new Error(`${p.point}: the published manifest differs (${differs.join(', ')})`);
        from = site.sectionsFrom;
      }
      const site = {
        ...(facts.counts ? {counts: facts.counts} : {}),
        ...(Object.hasOwn(facts, 'maritimeContract') ? {maritimeContract: facts.maritimeContract} : {}),
        sections: facts.sections,
        sectionsFrom: from,
      };
      out.push({buildAt: point.buildAt, sha256: point.sha256, from, site});
      log(`${point.buildAt} ${point.sha256.slice(0, 16)}: ${from}`);
    }
  return out;
}

/** Text of v1/site-legacy.json: one point per line, oldest first. */
export const legacyText = rows => '{"points":[\n' + rows.map(r => JSON.stringify(r)).join(',\n') + '\n]}\n';

/** Write v1/site-legacy.json once; refuses when it exists. */
export function writeLegacy(dir, rows) {
  const text = legacyText(rows);
  writeFile(path.join(dir, ROOT, SITE_LEGACY), text, {once: true});
  return text;
}

/**
 * Record one snapshot. bytes must already match manifest.sha256.
 * Returns {recorded:false} when the snapshot is recorded already, and
 * {recorded:false, older:true} when it was built before the newest point.
 */
export function record(dir, {manifest, bytes, recordedAt = new Date().toISOString(), via = null}, options = {}) {
  const opt = {...DEFAULTS, ...options};
  if (sha256(bytes) !== manifest.sha256) throw new Error('snapshot bytes do not match the manifest');
  const top = latest(dir);
  if (pointBySha(dir, manifest.sha256)) return {recorded: false, sha256: manifest.sha256, buildAt: manifest.buildAt};
  // The site went back to an older build it never showed while we recorded:
  // points stay in buildAt order, so it is left out (and reported).
  if (top && Date.parse(manifest.buildAt) <= Date.parse(top.buildAt))
    return {recorded: false, older: true, sha256: manifest.sha256, buildAt: manifest.buildAt};

  const when = stamp(manifest.buildAt);
  const pointPath = `points/${when.day}/${when.time}-${manifest.sha256.slice(0, 16)}.json`;
  const makeFile = (tier, group, lines) => {
    const label = tier === BASE_TIER ? `base-${group}` : tier === 0 ? 'new' : 'merged';
    const tag = sha256(lines.join('\n')).slice(0, 16);
    return {name: `entries/${when.day}/${when.time}-${label}-${tag}.ndjson.gz`, tier, group, lines, fresh: true};
  };
  const textAt = texts();

  // The previous point: its files, every text in them, and its elements by key.
  const prev = top ? readPoint(dir, top.point) : null;
  const keyPath = prev?.delta ? prev.delta.from : top?.point;
  const keyframe = prev && !prev.raw ? (prev.delta ? readPoint(dir, keyPath) : prev) : null;
  const prevPools = prev && !prev.raw ? pointRefs(prev, keyframe) : [];
  let files =
    prev && !prev.raw
      ? prev.files.map(f => ({...loadEntryFile(dir, f), tier: f.tier, group: f.group, bytes: f.bytes}))
      : [];
  const byText = new Map();
  // Unused lines can be patches whose base file is gone; only used lines must resolve.
  const prevRefs = prev && !prev.raw ? [prev.frame, ...prevPools.map(p => p.flat)].flat() : [];
  const used = usage(files, prevRefs);
  // The lines the previous point used come first. After one group's base was
  // rewritten, the same text is also in an older file that other groups still
  // need; an unchanged element must stay on the rewritten line, or the next
  // point sends its readers back to the older file.
  for (let i = 0; i < prevRefs.length; i += 2) {
    const t = textAt(files, prevRefs[i], prevRefs[i + 1]);
    if (!byText.has(t)) byText.set(t, [prevRefs[i], prevRefs[i + 1]]);
  }
  files.forEach((f, fi) =>
    f.lines.forEach((line, li) => {
      let t;
      try {
        t = textAt(files, fi, li);
      } catch (error) {
        if (used[fi].has(li)) throw error;
        return;
      }
      if (!byText.has(t)) byText.set(t, [fi, li]);
    }),
  );
  // Patches chain: each is against the element's previous version, until
  // the chain is MAX_CHAIN long; then the element is written in full again.
  const depth = (fi, li) => {
    let n = 0;
    for (let line = files[fi].lines[li]; isPatch(line); n++) {
      [fi, li] = baseOf(files, fi, line);
      line = files[fi].lines[li];
    }
    return n;
  };
  const prevByKey = new Map();
  if (prev && !prev.raw) {
    prevByKey.set(FRAME_KEY, prev.frame);
    for (const {path: poolPath, flat} of prevPools)
      for (let i = 0; i < flat.length; i += 2)
        prevByKey.set(elementKey(poolPath, textAt(files, flat[i], flat[i + 1]), i / 2), [flat[i], flat[i + 1]]);
  }

  const text = Buffer.from(bytes).toString('utf8');
  const parts = decompose(text, POOLED_PATHS);
  let point;
  let newElements = 0;
  let rebased = true;
  const rebasedGroups = [];
  let flatRefs = null; // [{path, flat}] of the new point, for the per-tab report
  if (!parts) {
    // Not in the expected form: keep the snapshot whole; the next point starts afresh.
    files = [makeFile(BASE_TIER, 'raw', [JSON.stringify(text)])];
    point = {raw: [0, 0]};
    newElements = 1;
  } else {
    // Each element: an existing line with the same text, or a new line
    // (a patch against the element's previous version when that is shorter).
    const fresh = [],
      freshIndex = files.length;
    const refOf = (t, key) => {
      // An unchanged element keeps the line it had. The same text can also be
      // in another group's file (an MSIL entry and a maritime notice alike);
      // taking that line would make this group's reader fetch that file too.
      const base = prevByKey.get(key);
      if (base && textAt(files, ...base) === t) return base;
      const hit = byText.get(t);
      if (hit) return hit;
      let line = t;
      if (base && depth(...base) < opt.maxChain) {
        try {
          const baseValue = JSON.parse(textAt(files, ...base));
          const patch = diff(baseValue, JSON.parse(t));
          if (patch && JSON.stringify(applyPatch(baseValue, patch)) === t) {
            const candidate = '~' + JSON.stringify({f: files[base[0]].name, l: base[1], p: patch});
            if (candidate.length < t.length * opt.patchRatio) line = candidate;
          }
        } catch {
          /* keep the full text */
        }
      }
      fresh.push(line);
      byText.set(t, [freshIndex, fresh.length - 1]);
      return [freshIndex, fresh.length - 1];
    };
    let refs = [];
    const groups = []; // group of each ref (per pair)
    refs.push(...refOf(parts.frame, FRAME_KEY));
    groups.push(groupOf(null));
    const pools = parts.pools.map(pool => {
      const start = refs.length;
      pool.items.forEach((t, i) => {
        refs.push(...refOf(t, elementKey(pool.path, t, i)));
        groups.push(groupOf(pool.path));
      });
      return {path: pool.path, start, end: refs.length};
    });
    newElements = fresh.length;
    if (fresh.length) files.push(makeFile(0, null, fresh));

    let merged = false;
    // Too many files: the ones with the fewest used bytes (mostly notices
    // that have expired) are merged into one, keeping only the used lines.
    const liveBytes = () => {
      const used = usage(files, refs);
      return files.map((f, fi) => [...used[fi]].reduce((n, li) => n + f.lines[li].length, 0));
    };
    const others = files.map((f, i) => i).filter(i => files[i].tier !== BASE_TIER);
    if (others.length > opt.maxFiles) {
      const live = liveBytes();
      const chosen = new Set(
        others.sort((x, y) => live[x] - live[y]).slice(0, others.length - Math.floor(opt.maxFiles / 2)),
      );
      ({files, refs} = mergeFiles(files, refs, chosen, lines => makeFile(1, null, lines), textAt));
      merged = true;
      files = dropUnused(files, refs);
    }

    // New base files. For every group when unused bytes outweigh used ones.
    // Otherwise for each group whose reader fetches more than readFactor
    // times its base file (every file holding one of its lines or the base
    // of one of its patches, at its size on the wire). A base file smaller
    // than readFloor counts as that size: a group of a few lines is not
    // rewritten at every point. The rest (the frame
    // and the source listings) is small and changes at every point; it is
    // rewritten along with any group, so that a tab read right after its
    // rewrite does not need the older files for the frame alone.
    rebased = false;
    {
      const used = usage(files, refs);
      let live = 0,
        dead = 0;
      files.forEach((f, fi) =>
        f.lines.forEach((line, li) => {
          if (used[fi].has(li)) live += line.length;
          else dead += line.length;
        }),
      );
      const all = !files.some(f => f.tier === BASE_TIER) || dead > live * opt.deadRatio;
      const refsOf = group => {
        const mine = [];
        for (let i = 0; i < refs.length; i += 2) if (groups[i / 2] === group) mine.push(refs[i], refs[i + 1]);
        return mine;
      };
      const packedSize = f => (f.bytes ??= (f.packed = pack(f.lines)).byteLength);
      const due = new Set();
      for (const group of new Set(groups)) {
        if (all) due.add(group);
        else if (group !== 'meta') {
          const mine = usage(files, refsOf(group));
          const base = files.find((f, fi) => f.tier === BASE_TIER && f.group === group && mine[fi].size);
          const cost = files.reduce((n, f, fi) => n + (mine[fi].size ? packedSize(f) : 0), 0);
          if (cost > Math.max(base ? packedSize(base) : 0, opt.readFloor) * opt.readFactor) due.add(group);
        }
      }
      if (due.size) due.add('meta');
      for (const group of new Set(groups)) {
        if (!due.has(group)) continue;
        const want = new Set();
        for (let i = 0; i < refs.length; i += 2) if (groups[i / 2] === group) want.add(i);
        ({files, refs} = mergeFiles(files, refs, null, lines => makeFile(BASE_TIER, group, lines), textAt, want));
        rebased = true;
        rebasedGroups.push(group);
      }
    }
    files = dropUnused(files, refs);
    // Refs: in full, or as changes from the day's full point while no files
    // were merged and the changes are much shorter.
    flatRefs = pools.map(p => ({path: p.path, flat: refs.slice(p.start, p.end)}));
    const full = pools.map(p => ({path: p.path, refs: encodeRefs(refs.slice(p.start, p.end))}));
    point = {frame: refs.slice(0, 2), pools: full};
    if (keyframe && !merged && !rebased && stamp(keyframe.buildAt).day === when.day) {
      const baseNames = keyframe.files.map(f => f.name),
        names = files.map(f => f.name);
      const base = new Map(pointRefs(keyframe).map(p => [p.path, p.flat]));
      const delta = pools.map(p => ({
        path: p.path,
        ops: diffRefs(base.get(p.path) ?? [], baseNames, refs.slice(p.start, p.end), names),
      }));
      if (JSON.stringify(delta).length < JSON.stringify(full).length * 0.5)
        point = {frame: refs.slice(0, 2), delta: {from: keyPath, pools: delta}};
    }
  }

  // Write the new entry files, then the point, the day index and latest.json.
  let written = 0;
  const listed = files.map(f => {
    if (!f.fresh) return prev.files.find(p => p.name === f.name);
    const packed = f.packed ?? pack(f.lines);
    writeFile(inArchive(dir, f.name), packed, {once: true});
    written += packed.byteLength;
    return {
      name: f.name,
      sha256: sha256(packed),
      bytes: packed.byteLength,
      tier: f.tier,
      ...(f.group ? {group: f.group} : {}),
      lines: f.lines.length,
    };
  });
  // What the site published beside the snapshot, kept only when the
  // snapshot and the tabs built from these files give the same values.
  let site = null,
    differs = [];
  try {
    const facts = siteOf(text);
    const built = facts.sections ? builtSections({format: FORMAT, files, ...point}, files, keyframe) : null;
    ({site, differs} = checkSite(manifest, facts, built));
  } catch (error) {
    differs = [`not computed: ${error.message}`];
  }
  point = {
    format: FORMAT,
    sha256: manifest.sha256,
    byteLength: bytes.byteLength,
    buildAt: manifest.buildAt,
    manifestFile: manifest.file,
    recordedAt,
    via,
    ...(site ? {site} : {}),
    files: listed,
    ...point,
  };
  const pointText = JSON.stringify(point) + '\n';
  writeFile(inArchive(dir, pointPath), pointText, {once: true});
  written += Buffer.byteLength(pointText);
  const entry = {buildAt: manifest.buildAt, sha256: manifest.sha256, point: pointPath};
  const index = [...dayIndex(dir, manifest.buildAt), entry].sort((a, b) => a.buildAt.localeCompare(b.buildAt));
  const first = firstBuildAt(dir, top, manifest.buildAt);
  writeFile(path.join(dir, ROOT, 'index', `${when.day}.json`), JSON.stringify({points: index}, null, 1) + '\n');
  updateMonth(dir, manifest.buildAt);
  writeFile(path.join(dir, ROOT, 'latest.json'), JSON.stringify({...entry, firstBuildAt: first}, null, 1) + '\n');

  // Read everything back from disk before reporting success.
  rebuild(dir, pointPath);
  return {
    recorded: true,
    sha256: manifest.sha256,
    buildAt: manifest.buildAt,
    point: pointPath,
    newElements,
    // The values the manifest published beside the snapshot, as kept in the point (null: none kept).
    site,
    siteDiffers: differs,
    rebased,
    rebasedGroups,
    // Entry files (count, bytes) a reader showing one tab fetches, besides the point files.
    tabs: tabReads(point, files, flatRefs ?? [], listed),
    // What a reader fetches for this point: the point, its full point, the entry files.
    readFiles: listed.length + 1 + (point.delta ? 1 : 0),
    readBytes:
      listed.reduce((n, f) => n + f.bytes, 0) +
      Buffer.byteLength(pointText) +
      (point.delta ? fs.statSync(inArchive(dir, point.delta.from)).size : 0),
    written,
  };
}
