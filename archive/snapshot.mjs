// Read the snapshot NOTAM Watch is publishing now, from its public files only.
//
// manifest.json names one canonical JSON snapshot by its full SHA-256. The
// bytes come in one of three forms, all checked against that hash:
//   compressed  one gzip file (preferred: the smallest download)
//   transport   byte chunks, each with its own length and SHA-256, joined in order
//   file        the plain JSON
// Anything that does not reproduce the manifest's hash is refused.
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';

export const SITE = 'https://notam-watch.pages.dev';
export const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
export const MAX_INLINE_BYTES = 25 * 1024 * 1024;
export const PART_BYTES = 8 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const HEX64 = /^[a-f0-9]{64}$/;

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function check(ok, message) {
  if (!ok) throw new Error(message);
}
const isSize = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;

/** Validate the parts of the manifest this reader relies on. */
export function validateManifest(manifest) {
  check(manifest && typeof manifest === 'object' && !Array.isArray(manifest), 'manifest is not an object');
  check(manifest.schemaVersion === 1, 'unknown manifest schemaVersion');
  check(typeof manifest.sha256 === 'string' && HEX64.test(manifest.sha256), 'manifest sha256 is missing');
  const prefix = manifest.sha256.slice(0, 16);
  check(manifest.file === `snapshot-${prefix}.json`, 'manifest file does not match its sha256');
  check(
    typeof manifest.buildAt === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(manifest.buildAt) &&
      Number.isFinite(Date.parse(manifest.buildAt)),
    'manifest buildAt is missing',
  );
  if (manifest.compressed !== undefined) {
    const c = manifest.compressed;
    check(c && c.schemaVersion === 1 && c.kind === 'gzip', 'unknown compressed descriptor');
    check(typeof c.sha256 === 'string' && HEX64.test(c.sha256), 'compressed sha256 is missing');
    check(c.file === `snapshot-${prefix}.gzip-${c.sha256.slice(0, 16)}.bin`, 'compressed file name does not match');
    check(isSize(c.byteLength, MAX_SNAPSHOT_BYTES), 'compressed byteLength is invalid');
    check(isSize(c.decodedByteLength, MAX_SNAPSHOT_BYTES), 'compressed decodedByteLength is invalid');
  }
  if (manifest.transport !== undefined && manifest.transport !== null) {
    const t = manifest.transport;
    check(t.schemaVersion === 1 && t.kind === 'byte-chunks', 'unknown transport descriptor');
    check(isSize(t.byteLength, MAX_SNAPSHOT_BYTES), 'transport byteLength is invalid');
    check(Array.isArray(t.parts) && t.parts.length > 0, 'transport has no parts');
    let total = 0;
    t.parts.forEach((part, i) => {
      check(typeof part.sha256 === 'string' && HEX64.test(part.sha256), 'part sha256 is missing');
      const index = String(i).padStart(3, '0');
      check(
        part.file === `snapshot-${prefix}.part-${index}-${part.sha256.slice(0, 16)}.bin`,
        'part file name does not match',
      );
      const last = i === t.parts.length - 1;
      check(last ? isSize(part.byteLength, PART_BYTES) : part.byteLength === PART_BYTES, 'part byteLength is invalid');
      total += part.byteLength;
    });
    check(total === t.byteLength, 'parts do not add up to the transport byteLength');
  }
  return manifest;
}

async function readBody(response, limit, expected) {
  check(response.ok, `HTTP ${response.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    check(size <= limit, 'response is larger than allowed');
    chunks.push(chunk);
  }
  check(expected === undefined || size === expected, 'response length does not match');
  return Buffer.concat(chunks, size);
}

/** fetch() wrapper: GET only, no cookies, a generic client name. */
export function siteReader({site = SITE, fetcher = fetch} = {}) {
  return async (file, limit, expected) => {
    const response = await fetcher(`${site}/data/${file}`, {
      method: 'GET',
      redirect: 'error',
      headers: {'user-agent': 'notam-archive'},
      signal: AbortSignal.timeout(120_000),
    });
    return readBody(response, limit, expected);
  };
}

export async function readManifest(read) {
  const bytes = await read('manifest.json', MAX_MANIFEST_BYTES);
  return validateManifest(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)));
}

/** Fetch the snapshot named by the manifest; returns bytes whose SHA-256 is manifest.sha256. */
export async function readSnapshot(manifest, read) {
  const errors = [];
  const verified = (bytes, how) => {
    check(sha256(bytes) === manifest.sha256, `${how}: snapshot sha256 does not match the manifest`);
    return bytes;
  };
  if (manifest.compressed) {
    try {
      const c = manifest.compressed;
      const packed = await read(c.file, c.byteLength, c.byteLength);
      check(sha256(packed) === c.sha256, 'gzip file sha256 does not match');
      const bytes = gunzipSync(packed, {maxOutputLength: MAX_SNAPSHOT_BYTES});
      check(bytes.byteLength === c.decodedByteLength, 'gzip decoded length does not match');
      return {bytes: verified(bytes, 'compressed'), via: 'compressed'};
    } catch (error) {
      errors.push(`compressed: ${error.message}`);
    }
  }
  if (manifest.transport) {
    try {
      const parts = [];
      for (const part of manifest.transport.parts) {
        const bytes = await read(part.file, part.byteLength, part.byteLength);
        check(sha256(bytes) === part.sha256, `${part.file}: sha256 does not match`);
        parts.push(bytes);
      }
      // Join raw bytes before any decoding: a part can end inside a UTF-8 character.
      const bytes = Buffer.concat(parts, manifest.transport.byteLength);
      return {bytes: verified(bytes, 'transport'), via: 'transport'};
    } catch (error) {
      errors.push(`transport: ${error.message}`);
    }
  } else {
    try {
      const bytes = await read(manifest.file, MAX_INLINE_BYTES);
      return {bytes: verified(bytes, 'inline'), via: 'inline'};
    } catch (error) {
      errors.push(`inline: ${error.message}`);
    }
  }
  throw new Error(`snapshot could not be read: ${errors.join('; ')}`);
}
