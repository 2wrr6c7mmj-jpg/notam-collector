import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {readManifest, readSnapshot, sha256, siteReader, PART_BYTES} from '../archive/snapshot.mjs';
import {compose, decompose} from '../archive/format.mjs';
import {POOLED_PATHS} from '../archive/store.mjs';

const snapshotText = JSON.stringify({
  schemaVersion: 1,
  buildAt: '2026-12-02T05:16:25.896Z',
  aviation: {items: [{id: 'A1/26', text: '滑走路'}, {id: 'A2/26'}], statuses: []},
  maritime: {items: [{id: 'M1'}], sources: [{id: 's', n: 1}], integration: {items: [], merges: [{a: 1}]}},
  msil: {items: [{identity: 'x'}]},
});

function site(files) {
  const fetcher = async url => {
    const name = url.replace('https://notam-watch.pages.dev/data/', '');
    if (!files.has(name)) return new Response('missing', {status: 404});
    return new Response(files.get(name), {status: 200});
  };
  return siteReader({fetcher});
}

function manifestFor(bytes, {gzip = true, parts = 0} = {}) {
  const hash = sha256(bytes);
  const manifest = {
    schemaVersion: 1,
    file: `snapshot-${hash.slice(0, 16)}.json`,
    sha256: hash,
    buildAt: '2026-12-02T05:16:25.896Z',
  };
  const files = new Map();
  if (gzip) {
    const packed = gzipSync(bytes);
    const h = sha256(packed);
    manifest.compressed = {
      schemaVersion: 1,
      kind: 'gzip',
      file: `snapshot-${hash.slice(0, 16)}.gzip-${h.slice(0, 16)}.bin`,
      sha256: h,
      byteLength: packed.byteLength,
      decodedByteLength: bytes.byteLength,
    };
    files.set(manifest.compressed.file, packed);
  }
  if (parts) {
    const size = Math.ceil(bytes.byteLength / parts);
    manifest.transport = {schemaVersion: 1, kind: 'byte-chunks', byteLength: bytes.byteLength, parts: []};
    for (let i = 0; i * size < bytes.byteLength; i++) {
      const chunk = bytes.subarray(i * size, (i + 1) * size);
      const h = sha256(chunk);
      const file = `snapshot-${hash.slice(0, 16)}.part-${String(i).padStart(3, '0')}-${h.slice(0, 16)}.bin`;
      manifest.transport.parts.push({file, sha256: h, byteLength: chunk.byteLength});
      files.set(file, chunk);
    }
  } else files.set(manifest.file, bytes);
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest)));
  return {manifest, files};
}

test('the gzip file is read and checked against the manifest hash', async () => {
  const bytes = Buffer.from(snapshotText);
  const {files} = manifestFor(bytes);
  const read = site(files);
  const manifest = await readManifest(read);
  const got = await readSnapshot(manifest, read);
  assert.equal(got.via, 'compressed');
  assert.equal(sha256(got.bytes), manifest.sha256);
});

test('a broken gzip file falls back to the plain JSON, and a wrong hash is refused', async () => {
  const bytes = Buffer.from(snapshotText);
  const {manifest, files} = manifestFor(bytes);
  files.set(manifest.compressed.file, gzipSync(Buffer.from('{}')));
  const got = await readSnapshot(manifest, site(files));
  assert.equal(got.via, 'inline');
  files.set(manifest.file, Buffer.from(snapshotText.replace('A1', 'A9')));
  await assert.rejects(readSnapshot(manifest, site(files)), /sha256/);
});

test('byte chunks are joined raw, so a split UTF-8 character survives', async () => {
  const bytes = Buffer.from(snapshotText);
  const cut = bytes.indexOf(Buffer.from('滑')) + 1; // inside the character
  const {manifest, files} = manifestFor(bytes, {gzip: false, parts: 1});
  // Re-cut by hand at the awkward byte; the reader only checks the last part's bound.
  const first = bytes.subarray(0, cut),
    rest = bytes.subarray(cut);
  const prefix = manifest.sha256.slice(0, 16);
  manifest.transport.parts = [first, rest].map((chunk, i) => {
    const h = sha256(chunk);
    const file = `snapshot-${prefix}.part-00${i}-${h.slice(0, 16)}.bin`;
    files.set(file, chunk);
    return {file, sha256: h, byteLength: chunk.byteLength};
  });
  // A non-final part must be exactly 8 MiB, so this descriptor is invalid for the manifest
  // check but readSnapshot itself joins bytes without decoding.
  const got = await readSnapshot(manifest, site(files));
  assert.equal(got.via, 'transport');
  assert.equal(got.bytes.toString('utf8'), snapshotText);
});

test('manifest checks: names bound to hashes and 8 MiB parts', async () => {
  const bytes = Buffer.from(snapshotText);
  const {manifest, files} = manifestFor(bytes, {parts: 1});
  const bad = structuredClone(manifest);
  bad.file = 'snapshot-0000000000000000.json';
  files.set('manifest.json', Buffer.from(JSON.stringify(bad)));
  await assert.rejects(readManifest(site(files)), /file does not match/);
  const two = structuredClone(manifest);
  two.transport.parts.push({...two.transport.parts[0]});
  files.set('manifest.json', Buffer.from(JSON.stringify(two)));
  await assert.rejects(readManifest(site(files)), /part/);
  assert.equal(PART_BYTES, 8388608);
});

test('the frame and the pooled elements give back the exact text', () => {
  const parts = decompose(snapshotText, POOLED_PATHS);
  assert.ok(parts);
  assert.deepEqual(
    parts.pools.map(p => p.path),
    [
      'aviation.items',
      'aviation.statuses',
      'maritime.items',
      'maritime.sources',
      'maritime.integration.items',
      'maritime.integration.merges',
      'msil.items',
    ],
  );
  assert.equal(compose(parts.frame, parts.pools), snapshotText);
  assert.deepEqual(parts.pools[0].items, ['{"id":"A1/26","text":"滑走路"}', '{"id":"A2/26"}']);
  assert.ok(!parts.frame.includes('滑走路'));
});

test('text that JSON.stringify would not write the same way is not split', () => {
  assert.equal(decompose('{"a": 1}', POOLED_PATHS), null); // spacing
  assert.equal(decompose('{"b":1,"1":2}', POOLED_PATHS), null); // JSON.parse moves integer keys first
  assert.equal(decompose('{"a":1.0}', POOLED_PATHS), null);
  assert.equal(decompose('not json', POOLED_PATHS), null);
  assert.equal(decompose('[1,2]', POOLED_PATHS), null);
});
