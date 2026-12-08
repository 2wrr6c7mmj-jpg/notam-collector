#!/usr/bin/env node
// Write v1/site-legacy.json once: the `site` of every point recorded before
// points kept it (README, "公開データの記録"). Needs a full checkout of the
// archive branch (every point and entry file). Each point is rebuilt and
// checked against its sha256; its tabs are computed from the snapshot and
// built from the archive as a reader does, and must agree. A manifest given
// with --manifest (a saved manifest.json) or --live (the one published now)
// that belongs to one of these points must agree as well; that point is
// marked "from": "manifest", the others "from": "snapshot".
//   node archive/site-legacy.mjs --dir <archive checkout> [--live] [--manifest file ...] [--dry-run]
// Refuses when the file exists.
import fs from 'node:fs';
import {parseArgs} from 'node:util';
import {readManifest, siteReader} from './snapshot.mjs';
import {ROOT, SITE_LEGACY, inArchive, legacySites, legacyText, writeLegacy} from './store.mjs';

const {values} = parseArgs({
  options: {
    dir: {type: 'string'},
    live: {type: 'boolean'},
    manifest: {type: 'string', multiple: true},
    site: {type: 'string'},
    'dry-run': {type: 'boolean'},
  },
});
if (!values.dir) throw new Error('--dir is required');
if (fs.existsSync(inArchive(values.dir, SITE_LEGACY))) throw new Error(`${ROOT}/${SITE_LEGACY} exists already`);

const manifests = new Map();
for (const file of values.manifest ?? []) {
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));
  manifests.set(m.sha256, m);
}
if (values.live) {
  const m = await readManifest(siteReader(values.site ? {site: values.site} : {}));
  manifests.set(m.sha256, m);
}

const rows = legacySites(values.dir, manifests, line => console.error(line));
if (!rows.length) {
  console.log('Every point keeps its site already. Nothing written.');
} else if (values['dry-run']) {
  process.stdout.write(legacyText(rows));
} else {
  writeLegacy(values.dir, rows);
  const checked = rows.filter(r => r.from === 'manifest').length;
  console.log(`Wrote ${ROOT}/${SITE_LEGACY}: ${rows.length} points, ${checked} checked against a published manifest.`);
}
