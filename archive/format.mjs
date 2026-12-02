// The archive format, shared by the recorder and by any reader.
// Pure functions only (no file system, no network), so a browser can use them.
//
// A recorded point is one published snapshot. Its point file lists every
// entry file it needs and, for the frame and each pooled array, where each
// element's text is. An entry file is gzip of lines; a line is either
//   the exact JSON text of one element, or
//   "~" + {"f": <entry file name, or "" for this file>, "l": <line>, "p": <patch>}
// meaning: take that line's text (itself possibly a patch), parse it, apply
// the patch, JSON.stringify.
// Elements are joined back into the frame, and the result must hash to the
// point's sha256.

export const FORMAT = 'notam-watch-archive/1';
const MARK = '\u0000archive-pool:';

/** JSON value equality (key order matters: the text has to come back exactly). */
function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Patch turning a into b, or null when they are not both plain objects or
 * both arrays.
 *   object: {k?: keys of b in order (when they differ), s?: {key: value}, d?: {key: patch}}
 *   array of the same length: {s?: {index: value}, d?: {index: patch}}
 *   array of another length:  {a: [common head length, common tail length, middle of b]}
 */
export function diff(a, b) {
  const arrays = Array.isArray(a) && Array.isArray(b);
  if (arrays && a.length !== b.length) {
    // Different lengths: keep the common start and end, write the middle.
    let head = 0,
      tail = 0;
    while (head < a.length && head < b.length && same(a[head], b[head])) head++;
    while (tail < a.length - head && tail < b.length - head && same(a[a.length - 1 - tail], b[b.length - 1 - tail]))
      tail++;
    return {a: [head, tail, b.slice(head, b.length - tail)]};
  }
  if (!arrays && (!isObject(a) || !isObject(b))) return null;
  const patch = {};
  const keys = arrays ? b.map((_, i) => String(i)) : Object.keys(b);
  if (!arrays) {
    const ka = Object.keys(a);
    if (ka.length !== keys.length || ka.some((k, i) => k !== keys[i])) patch.k = keys;
  }
  for (const key of keys) {
    if (!Object.hasOwn(a, key)) (patch.s ??= Object.create(null))[key] = b[key];
    else if (!same(a[key], b[key])) {
      const inner = diff(a[key], b[key]);
      if (inner && JSON.stringify(inner).length < JSON.stringify(b[key]).length)
        (patch.d ??= Object.create(null))[key] = inner;
      else (patch.s ??= Object.create(null))[key] = b[key];
    }
  }
  return patch;
}

export function applyPatch(a, patch) {
  if (Array.isArray(a)) {
    if (patch.a) {
      const [head, tail, middle] = patch.a;
      if (head + tail > a.length) throw new Error('array patch does not fit its base');
      return [...a.slice(0, head), ...middle, ...a.slice(a.length - tail)];
    }
    const out = a.slice();
    for (const [i, v] of Object.entries(patch.s ?? {})) out[Number(i)] = v;
    for (const [i, p] of Object.entries(patch.d ?? {})) out[Number(i)] = applyPatch(a[Number(i)], p);
    return out;
  }
  if (!isObject(a)) throw new Error('patch base is not an object or array');
  // No prototype: a key named "__proto__" stays an ordinary key, as in JSON.parse.
  const out = Object.create(null);
  for (const key of patch.k ?? Object.keys(a)) {
    if (patch.s && Object.hasOwn(patch.s, key)) out[key] = patch.s[key];
    else if (patch.d && Object.hasOwn(patch.d, key)) out[key] = applyPatch(a[key], patch.d[key]);
    else if (Object.hasOwn(a, key)) out[key] = a[key];
    else throw new Error(`patch names a missing key: ${key}`);
  }
  return out;
}

/** Split a frame object's text marker for a pooled path. */
export const marker = path => JSON.stringify(MARK + path);

/**
 * Break the snapshot text into a frame (the object with each pooled array
 * replaced by a marker string) and the element texts of the pooled arrays.
 * Returns null unless joining them gives back exactly the same text.
 */
export function decompose(text, paths) {
  let root;
  try {
    root = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(root)) return null;
  const pools = [];
  for (const path of paths) {
    const keys = path.split('.');
    let parent = root;
    for (const key of keys.slice(0, -1)) parent = isObject(parent) && Object.hasOwn(parent, key) ? parent[key] : null;
    const last = keys.at(-1);
    if (!isObject(parent) || !Array.isArray(parent[last])) continue;
    pools.push({path, items: parent[last].map(item => JSON.stringify(item))});
    parent[last] = MARK + path;
  }
  const frame = JSON.stringify(root);
  for (const pool of pools) {
    const m = marker(pool.path);
    const at = frame.indexOf(m);
    if (at < 0 || frame.indexOf(m, at + 1) >= 0) return null;
  }
  const parts = {frame, pools};
  return compose(frame, pools) === text ? parts : null;
}

/** Put the elements back into the frame. pools: [{path, items: string[]}] */
export function compose(frame, pools) {
  let text = frame;
  for (const {path, items} of pools) {
    const m = marker(path);
    const at = text.indexOf(m);
    if (at < 0) throw new Error(`frame has no place for ${path}`);
    text = text.slice(0, at) + '[' + items.join(',') + ']' + text.slice(at + m.length);
  }
  return text;
}

/**
 * [file, line, file, line, ...] -> runs [file, gap, count, ...]. A run is
 * `count` consecutive lines of one file; `gap` is its first line minus the
 * line after the previous run in the same file (0 for the first run of a file
 * starting at line 0), which keeps the numbers small when elements move.
 */
export function encodeRefs(refs) {
  const runs = [];
  for (let i = 0; i < refs.length; i += 2) {
    const f = refs[i],
      l = refs[i + 1],
      n = runs.length;
    if (n && runs[n - 3] === f && runs[n - 2] + runs[n - 1] === l) runs[n - 1]++;
    else runs.push(f, l, 1);
  }
  const next = new Map();
  for (let i = 0; i < runs.length; i += 3) {
    const f = runs[i],
      first = runs[i + 1];
    runs[i + 1] = first - (next.get(f) ?? 0);
    next.set(f, first + runs[i + 2]);
  }
  return runs;
}

export function decodeRefs(runs) {
  if (!Array.isArray(runs) || runs.length % 3) throw new Error('bad refs');
  const refs = [],
    next = new Map();
  for (let i = 0; i < runs.length; i += 3) {
    const f = runs[i],
      first = (next.get(f) ?? 0) + runs[i + 1],
      count = runs[i + 2];
    if (!Number.isSafeInteger(first) || first < 0 || !(count > 0)) throw new Error('bad refs');
    for (let k = 0; k < count; k++) refs.push(f, first + k);
    next.set(f, first + count);
  }
  return refs;
}

/** Lines of an entry file (already gunzipped, decoded UTF-8). */
export function entryLines(text) {
  if (text === '') return [];
  if (!text.endsWith('\n')) throw new Error('entry file does not end with a newline');
  return text.slice(0, -1).split('\n');
}

/**
 * Resolves (file index, line) to element text across the files of one point.
 * files: [{name, lines: string[]}]
 */
export function resolver(files) {
  const byName = new Map(files.map((f, i) => [f.name, i]));
  const cache = new Map();
  const resolve = (fi, li, depth = 0) => {
    const key = fi * 1e7 + li;
    if (cache.has(key)) return cache.get(key);
    const file = files[fi];
    if (!file || li < 0 || li >= file.lines.length) throw new Error(`missing entry ${fi}:${li}`);
    let text = file.lines[li];
    if (text.startsWith('~')) {
      if (depth > 64) throw new Error('patch chain too deep');
      const {f, l, p} = JSON.parse(text.slice(1));
      const bi = f === '' ? fi : byName.get(f);
      if (bi === undefined) throw new Error(`patch base file ${f} is not listed`);
      text = JSON.stringify(applyPatch(JSON.parse(resolve(bi, l, depth + 1)), p));
    }
    cache.set(key, text);
    return text;
  };
  return resolve;
}

/**
 * A point either lists its refs in full (`pools`), or (`delta`) names an
 * earlier full point of the same day and says how its lists changed:
 *   delta: {from: <point path>, pools: [{path, ops}]}
 * ops is a flat list of integers:
 *   start + 1, count        copy `count` refs of the earlier list from `start`
 *   -(file + 1), line, count  `count` consecutive lines of one file of this point
 * Refs copied from the earlier point are renamed to this point's files by name.
 */
export function diffRefs(baseFlat, baseNames, flat, names) {
  const position = new Map();
  for (let i = baseFlat.length - 2; i >= 0; i -= 2)
    position.set(`${baseNames[baseFlat[i]]}\n${baseFlat[i + 1]}`, i / 2);
  const ops = [];
  let last = null;
  for (let i = 0; i < flat.length; i += 2) {
    const at = position.get(`${names[flat[i]]}\n${flat[i + 1]}`);
    const n = ops.length;
    if (at !== undefined) {
      if (last === 'copy' && ops[n - 2] - 1 + ops[n - 1] === at) ops[n - 1]++;
      else (ops.push(at + 1, 1), (last = 'copy'));
    } else {
      if (last === 'line' && ops[n - 3] === -(flat[i] + 1) && ops[n - 2] + ops[n - 1] === flat[i + 1]) ops[n - 1]++;
      else (ops.push(-(flat[i] + 1), flat[i + 1], 1), (last = 'line'));
    }
  }
  return ops;
}

export function applyRefOps(baseFlat, baseNames, ops, names) {
  const index = new Map(names.map((n, i) => [n, i]));
  const flat = [];
  for (let k = 0; k < ops.length; ) {
    if (ops[k] > 0) {
      const start = ops[k] - 1,
        count = ops[k + 1];
      if (!(count > 0) || (start + count) * 2 > baseFlat.length) throw new Error('bad copy op');
      for (let j = start; j < start + count; j++) {
        const fi = index.get(baseNames[baseFlat[2 * j]]);
        if (fi === undefined) throw new Error(`copied ref names a file this point does not list`);
        flat.push(fi, baseFlat[2 * j + 1]);
      }
      k += 2;
    } else {
      const fi = -ops[k] - 1,
        line = ops[k + 1],
        count = ops[k + 2];
      if (!(fi < names.length) || !(count > 0)) throw new Error('bad line op');
      for (let j = 0; j < count; j++) flat.push(fi, line + j);
      k += 3;
    }
  }
  return flat;
}

/** Flat refs of every pool of a point; `keyframe` is the point named by delta.from. */
export function pointRefs(point, keyframe = null) {
  if (!point.delta) return point.pools.map(({path, refs}) => ({path, flat: decodeRefs(refs)}));
  if (!keyframe || keyframe.delta || !keyframe.pools) throw new Error('delta point needs its full point');
  const baseNames = keyframe.files.map(f => f.name),
    names = point.files.map(f => f.name);
  const base = new Map(keyframe.pools.map(p => [p.path, decodeRefs(p.refs)]));
  return point.delta.pools.map(({path, ops}) => ({
    path,
    flat: applyRefOps(base.get(path) ?? [], baseNames, ops, names),
  }));
}

/** Rebuild the snapshot text of a point from its point file and loaded entry files. */
export function assemble(point, files, keyframe = null) {
  if (point.format !== FORMAT) throw new Error('unknown point format');
  if (files.length !== point.files.length) throw new Error('entry files do not match the point');
  const resolve = resolver(files);
  // A snapshot that could not be split is kept whole, as one JSON string line.
  if (point.raw) return JSON.parse(resolve(point.raw[0], point.raw[1]));
  const frame = resolve(point.frame[0], point.frame[1]);
  const pools = pointRefs(point, keyframe).map(({path, flat}) => {
    const items = [];
    for (let i = 0; i < flat.length; i += 2) items.push(resolve(flat[i], flat[i + 1]));
    return {path, items};
  });
  return compose(frame, pools);
}
