// Shared by the archive tests: a small stand-in for the published snapshot.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const sha256 = b => createHash('sha256').update(b).digest('hex');
export const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'archive-test-'));

// A small stand-in for the published snapshot: the same top-level shape,
// with seeded pseudo-random notices that come, change and go.
function rng(seed) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}
export function world(seed = 1) {
  const r = rng(seed);
  let next = 0;
  const notice = kind => ({
    id: `${kind}${next++}/26`,
    text: `${kind} NOTICE ${'本文'.repeat(1 + Math.floor(r() * 20))} ${r().toString(36)}`,
    start: Math.floor(r() * 1e12),
    shapes: [
      {
        kind: 'polygon',
        points: [
          [r(), r()],
          [r(), r()],
          [r(), r()],
        ],
      },
    ],
    detail: {summary: 'x'.repeat(Math.floor(r() * 50)), periods: [1, 2, 3]},
  });
  const state = {
    av: Array.from({length: 40}, () => notice('A')),
    mar: Array.from({length: 60}, () => notice('M')),
    msil: Array.from({length: 30}, () => ({identity: `ms-${next++}`, geometries: [[r(), r()]], text: 'm'})),
    sources: Array.from({length: 5}, (_, i) => ({id: `src${i}`, checkedAt: 0, count: 0})),
  };
  return {
    step(t) {
      // new, gone, changed, reordered, and volatile source times
      for (let i = 0; i < 3; i++) state.av.push(notice('A'));
      state.av.splice(Math.floor(r() * state.av.length), 3);
      const c = state.av[Math.floor(r() * state.av.length)];
      Object.assign(c, {detail: {...c.detail, summary: c.detail.summary + '!'}});
      if (r() < 0.5) state.mar.push(notice('M'));
      if (r() < 0.3) state.mar.splice(Math.floor(r() * state.mar.length), 1);
      const m = state.msil[Math.floor(r() * state.msil.length)];
      m.geometries = [...m.geometries, [r(), r()]];
      if (r() < 0.3) state.msil.reverse();
      state.sources.forEach(s => ((s.checkedAt = t), (s.count += 1)));
      return this.snapshot(t);
    },
    snapshot(t) {
      const buildAt = new Date(t).toISOString();
      const text = JSON.stringify({
        schemaVersion: 1,
        buildAt,
        aviation: {items: state.av, statuses: state.sources.map(s => ({code: s.id, fetchedAt: t})), fetchedAt: t},
        maritime: {
          items: state.mar,
          sources: state.sources,
          integration: {items: state.msil.map(m => ({$msil: true, id: m.identity})), merges: []},
        },
        msil: {items: state.msil, acquisition: {startedAt: buildAt, receipts: [{layer: 1, count: state.msil.length}]}},
      });
      const bytes = Buffer.from(text);
      const hash = sha256(bytes);
      return {manifest: {sha256: hash, buildAt, file: `snapshot-${hash.slice(0, 16)}.json`}, bytes};
    },
  };
}

export const T0 = Date.parse('2026-12-01T21:16:00Z');
export const H2 = 2 * 3600 * 1000;
export const listFiles = dir =>
  fs
    .readdirSync(dir, {recursive: true})
    .filter(f => fs.statSync(path.join(dir, f)).isFile())
    .sort();

/**
 * The manifest the site would publish beside a snapshot: counts,
 * maritimeContract when the snapshot has one, and the sections (each tab's
 * JSON without the other tab's top-level members). Written here without the
 * archive code: parse, drop members, stringify (the snapshot is
 * JSON.stringify output, so the bytes come back the same).
 */
export const SECTIONS = {aviation: ['aviation', 'aviationHistory'], maritime: ['maritime', 'msil']};
export function sectionOf(bytes, name) {
  const root = JSON.parse(Buffer.from(bytes).toString('utf8'));
  const others = Object.entries(SECTIONS).flatMap(([n, keys]) => (n === name ? [] : keys));
  return Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(root).filter(([k]) => !others.includes(k)))));
}
export function published({manifest, bytes}, {sections = true} = {}) {
  const root = JSON.parse(Buffer.from(bytes).toString('utf8'));
  return {
    ...manifest,
    ...(root.maritimeContract ? {maritimeContract: root.maritimeContract} : {}),
    counts: {aviation: root.aviation.items.length, maritime: root.maritime.items.length},
    ...(sections
      ? {
          sections: {
            schemaVersion: 1,
            kind: 'gzip-json',
            parts: Object.entries(SECTIONS).map(([name, keys]) => {
              const decoded = sectionOf(bytes, name);
              return {
                name,
                keys: keys.filter(k => Object.hasOwn(root, k)),
                file: `snapshot-${manifest.sha256.slice(0, 16)}.${name}-0000000000000000.bin`,
                sha256: '0'.repeat(64),
                byteLength: 1,
                decodedSha256: sha256(decoded),
                decodedByteLength: decoded.byteLength,
              };
            }),
          },
        }
      : {}),
  };
}
