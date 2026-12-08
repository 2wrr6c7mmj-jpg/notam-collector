// Record the snapshot the site is publishing now into an archive checkout.
// Used by record.mjs; `read` is a siteReader(), so tests can pass a fake site.
import fs from 'node:fs';
import path from 'node:path';
import {readManifest, readSnapshot} from './snapshot.mjs';
import {pointBySha, record} from './store.mjs';

const README = `# NOTAM Watch snapshot archive

Every snapshot published at https://notam-watch.pages.dev, recorded once per
publication. Commits are only ever added. Each point under v1/points/ lists the
entry files under v1/entries/ it is built from, and the SHA-256 of the
published snapshot. The layout and the rebuild tool (archive/rebuild.mjs) are
described in the README of the main branch.
`;

export async function recordLive({dir, read, summary = null, output = null, log = console.log, options = {}}) {
  const manifest = await readManifest(read);
  // Recorded already (newest point or any day's index): the snapshot is not fetched.
  const result = pointBySha(dir, manifest.sha256)
    ? {recorded: false, sha256: manifest.sha256, buildAt: manifest.buildAt}
    : record(dir, {manifest, ...(await readSnapshot(manifest, read))}, options);

  // The branch explains itself once; the file is never rewritten.
  const readme = path.join(dir, 'README.md');
  if (result.recorded && !fs.existsSync(readme)) fs.writeFileSync(readme, README, {flag: 'wx'});

  const line = result.recorded
    ? `Recorded ${result.buildAt} (${result.sha256.slice(0, 16)}): ${result.newElements} new elements, ` +
      `${result.written} bytes written; reading this point takes ${result.readFiles} files, ${result.readBytes} bytes` +
      Object.entries(result.tabs)
        .map(([tab, t]) => `; the ${tab} tab alone ${t.files} entry files, ${t.bytes} bytes`)
        .join('') +
      (result.rebasedGroups.length ? `. New base files: ${result.rebasedGroups.join(', ')}.` : '.') +
      (result.site
        ? ` Kept beside the snapshot: ${Object.keys(result.site)
            .filter(key => key !== 'sectionsFrom')
            .join(', ')}` +
          (result.site.sectionsFrom ? ` (sections from the ${result.site.sectionsFrom})` : '') +
          '.'
        : result.siteDiffers.length
          ? ` Not kept from the manifest (differs: ${result.siteDiffers.join(', ')}).`
          : ' The manifest has no values to keep beside the snapshot.')
    : result.older
      ? `Not recorded: ${result.buildAt} (${result.sha256.slice(0, 16)}) is older than the newest point. Nothing written.`
      : `Already recorded: ${result.buildAt} (${result.sha256.slice(0, 16)}). Nothing written.`;
  log(line);
  if (summary) fs.appendFileSync(summary, line + '\n');
  if (output)
    fs.appendFileSync(output, `recorded=${result.recorded}\nsha256=${result.sha256}\nbuild_at=${result.buildAt}\n`);
  return result;
}
