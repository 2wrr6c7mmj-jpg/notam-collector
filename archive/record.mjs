#!/usr/bin/env node
// Record the snapshot NOTAM Watch is publishing now into an archive checkout.
//   node archive/record.mjs --dir <archive checkout> [--summary file] [--output file]
// Writes nothing when the live snapshot is recorded already.
import fs from 'node:fs';
import {parseArgs} from 'node:util';
import {readManifest, readSnapshot, siteReader} from './snapshot.mjs';
import {record} from './store.mjs';

const {values} = parseArgs({
  options: {
    dir: {type: 'string'},
    site: {type: 'string'},
    summary: {type: 'string'},
    output: {type: 'string'},
  },
});
if (!values.dir) throw new Error('--dir is required');

const read = siteReader(values.site ? {site: values.site} : {});
const manifest = await readManifest(read);
const append = (file, text) => file && fs.appendFileSync(file, text);

let result;
const top = (() => {
  try {
    return JSON.parse(fs.readFileSync(`${values.dir}/v1/latest.json`, 'utf8'));
  } catch {
    return null;
  }
})();
if (top?.sha256 === manifest.sha256) {
  result = {recorded: false, sha256: manifest.sha256, buildAt: manifest.buildAt};
} else {
  const {bytes, via} = await readSnapshot(manifest, read);
  result = record(values.dir, {manifest, bytes, via});
}

// The branch explains itself once; the file is never rewritten.
const readme = `${values.dir}/README.md`;
if (result.recorded && !fs.existsSync(readme)) {
  fs.writeFileSync(
    readme,
    `# NOTAM Watch snapshot archive

Every snapshot published at https://notam-watch.pages.dev, recorded once per
publication. Commits are only ever added. Each point under v1/points/ lists the
entry files under v1/entries/ it is built from, and the SHA-256 of the
published snapshot. The layout and the rebuild tool (archive/rebuild.mjs) are
described in the README of the main branch.
`,
  );
}

const line = result.recorded
  ? `Recorded ${result.buildAt} (${result.sha256.slice(0, 16)}): ${result.newElements} new elements, ` +
    `${result.written} bytes written; reading this point takes ${result.readFiles} files, ${result.readBytes} bytes.`
  : result.older
    ? `Not recorded: ${result.buildAt} (${result.sha256.slice(0, 16)}) is older than the newest point. Nothing written.`
    : `Already recorded: ${result.buildAt} (${result.sha256.slice(0, 16)}). Nothing written.`;
console.log(line);
append(values.summary, line + '\n');
append(values.output, `recorded=${result.recorded}\nsha256=${result.sha256}\nbuild_at=${result.buildAt}\n`);
