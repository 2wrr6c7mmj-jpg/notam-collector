#!/usr/bin/env node
// Rebuild a recorded snapshot, byte for byte, from an archive checkout.
//   node archive/rebuild.mjs --dir <archive> --at 2026-10-30T15:00:00+09:00 --out snapshot.json
//   node archive/rebuild.mjs --dir <archive> --sha256 <hex> --check
//   node archive/rebuild.mjs --dir <archive> --all --check
// --at picks the newest point built at or before that time (what the site was
// showing then). The SHA-256 of the result is checked against the point.
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {ROOT, inArchive, latest, pointAt, pointBySha, rebuild} from './store.mjs';

const {values} = parseArgs({
  options: {
    dir: {type: 'string'},
    at: {type: 'string'},
    sha256: {type: 'string'},
    all: {type: 'boolean'},
    out: {type: 'string'},
    check: {type: 'boolean'},
  },
});
if (!values.dir) throw new Error('--dir is required');

let targets;
if (values.all) {
  const index = path.join(values.dir, ROOT, 'index');
  targets = fs
    .readdirSync(index, {recursive: true})
    .filter(f => f.endsWith('.json'))
    .sort()
    .flatMap(f => JSON.parse(fs.readFileSync(path.join(index, f), 'utf8')).points);
} else {
  const hit = values.sha256
    ? pointBySha(values.dir, values.sha256)
    : values.at
      ? pointAt(values.dir, new Date(values.at).toISOString())
      : latest(values.dir);
  if (!hit) throw new Error('no recorded point matches');
  targets = [hit];
}
for (const target of targets) {
  inArchive(values.dir, target.point); // a plain relative path, or stop
  const {point, bytes} = rebuild(values.dir, target.point);
  console.log(
    `${point.buildAt} ${point.sha256} ${bytes.byteLength} bytes from ${point.files.length + 1} files: sha256 matches`,
  );
  if (values.out && !values.check) fs.writeFileSync(values.out, bytes);
}
