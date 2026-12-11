// Past NOTAMs (the `history` branch, rows of the Korean AIM search with the
// AFTN text) as the collector serves them now: each row becomes the same
// Notice the FAA path makes (site/lib/nms-provider.ts featureToNotice), the
// rows in force at a time P are picked, and the locations go through
// codePayload (site/lib/nms-store.ts) as records fetched at P. Nothing is
// read from the network or written; the same rows and P give the same output
// whatever the clock says. (codePayload's NOTAMR/NOTAMC check reads the clock,
// but every NOTAMR/NOTAMC in a set is issued by P and its target is already
// off the list, so it marks nothing: none over 486 daily points.)
//
// Where the FAA list and these rows may differ (EST, NOTAMC, multipart
// NOTAMs, numbers without a series letter, the international set only) the
// choice is one entry of RULES, to be settled against the archive's first
// points (C3).
//
//   node --no-warnings --experimental-transform-types --import ./runtime/register.mjs \
//     history/replay-src.mjs --dir <history checkout> [--at <ISO time>]...
// prints the conversion counts and, for each --at, the notices per location.
import {createHash} from 'node:crypto';
import {readdirSync, readFileSync, existsSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {featureToNotice} from '../site/lib/nms-provider.ts';
import {codePayload} from '../site/lib/nms-store.ts';
import {batchCodes} from '../site/lib/locations.ts';
import {unpackDay} from './xnotam.mjs';

const HOUR = 3600000;

/** Every choice where the FAA list may not match the rows. Seen in the
 * collector's own list (`data` branch, nms.json of 2026-12-11, 3,381 notices)
 * unless marked otherwise. */
export const RULES = Object.freeze({
  /** A NOTAMC stays in the list this long from its issue time, with its end at
   * that time (231 of 231 NOTAMC had end - start = 72 h, start = issued). */
  notamcListMs: 72 * HOUR,
  /** 'keep': an EST end does not take the notice off the list; only a NOTAMR or
   * NOTAMC does (20 EST notices were listed 9 days to 22 years after C)).
   * 'end': off at the EST time, like a fixed end. */
  estAfterEnd: 'keep',
  /** 'merge': the parts of a multipart NOTAM (P2436/23A02, P2436/23B02) are one
   * notice under the base number (P2436/23), the text of each later part after
   * its E) added to the first; parts split by the AFTN length (same header and
   * issue time, other text) are joined the same way. 'separate': one notice a
   * part, numbered with the part (split pieces are still joined). The FAA list
   * held no multipart number. */
  multipart: 'merge',
  /** 'drop': numbers without a series letter (3354/23, all sent by RJAAYNYX for
   * Japanese military aerodromes) are left out; most have a twin with a letter
   * (ROAH 6,182 = ROAH H 6,182) and the FAA list held none. 'keep': in. */
  letterless: 'drop',
  /** A notice is listed from its issue time, also before B) (902 of 3,381
   * listed notices had not started yet). */
  listFrom: 'issued',
  /** The rows hold only the international set (sch_inorout=I); domestic
   * NOTAMs the FAA list may carry are not in them. Recorded, not applied. */
  scope: 'international',
});

/** The `source` of a replayed payload (codePayload says "FAA NMS API"). */
export const REPLAY_SOURCE = 'AIM Korea NOTAM search (aim.koca.go.kr), replayed';

const HEADER = /^([A-Z]?\d{4}\/\d{2})(?:([A-Z])(\d{2}))?\s+NOTAM([NRC])\b[ \t]*([A-Z]?\d{4}\/\d{2})?/;

/** yyMMddHHmm (UTC) to ms, or null (calendar-checked). */
export function stamp(value) {
  const m = String(value || '').match(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const t = Date.UTC(2000 + y, mo - 1, d, h, mi);
  const c = new Date(t);
  return c.getUTCMonth() === mo - 1 && c.getUTCDate() === d && c.getUTCHours() === h && c.getUTCMinutes() === mi ? t : null;
}

const iso = (ms) => new Date(ms).toISOString();

/** The NOTAM of one AFTN message, as the FAA list writes it: the address and
 * origin lines and the outer parentheses taken off, nothing else changed.
 * {text, closed} or null when no line opens with "(". */
export function noticeText(full) {
  const s = String(full || '');
  const at = s.search(/(?:^|\n)\(/);
  if (at < 0) return null;
  let text = s.slice(s.indexOf('(', at) + 1);
  // A relayed copy can carry the relay's service line after the message.
  const service = text.search(/\)[ \t]*\r?\n[ \t]*\r?\n[ \t]*(?:QSP|NNNN)\b/);
  if (service >= 0) text = text.slice(0, service + 1);
  text = text.replace(/\s+$/, '');
  const closed = text.endsWith(')');
  if (closed) text = text.slice(0, -1).replace(/\s+$/, '');
  return {text, closed};
}

/** Facts of one row, or {skip: reason}. */
export function rowFacts(row, rules = RULES) {
  const body = noticeText(row?.FULL_TEXT);
  if (!body || !body.text.trim()) return {skip: 'no-notam-text'};
  const h = body.text.match(HEADER);
  if (!h) return {skip: 'header'};
  const [, number, partLetter, partCount, kind, ref] = h;
  if (!/^[A-Z]/.test(number) && rules.letterless === 'drop') return {skip: 'letterless'};
  const location = String(row.LOCATION || '').trim().toUpperCase();
  if (!/^[A-Z]{4}$/.test(location)) return {skip: 'location'};
  const issued = stamp(row.ISSUE_TIME);
  if (issued === null) return {skip: 'issue-time'};
  const t = body.text.toUpperCase();
  const b = t.match(/B\)\s*(\d{10})/)?.[1];
  const c = t.match(/C\)\s*(\d{10}|PERM|UFN)(\s*EST\b)?/);
  let start = b ? stamp(b) : null, end = null, endKind = 'none';
  if (kind === 'C') {
    start = issued;
    endKind = 'notamc';
  } else {
    if (start === null) return {skip: b ? 'start-invalid' : 'start-missing'};
    if (!c) return {skip: 'end-missing'};
    if (c[1] === 'PERM') endKind = 'perm';
    else if (c[1] === 'UFN') endKind = 'ufn';
    else {
      end = stamp(c[1]);
      if (end === null) return {skip: 'end-invalid'};
      endKind = c[2] ? 'est' : 'time';
    }
  }
  return {
    seq: String(row.SEQ), location, number, part: partLetter || '', partCount: partCount ? Number(partCount) : 0,
    kind, ref: ref || '', issued, start, end, endKind, text: body.text, closed: body.closed,
  };
}

/** The text of a later piece that continues the first: what follows its E). */
function continuation(text) {
  const m = /(?:^|[\s(])E\)/.exec(text.toUpperCase());
  return m ? text.slice(m.index + m[0].length) : text;
}

const bySeq = (a, b) => (a.seq.length - b.seq.length) || (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0);
const order = (a, b) => a.issued - b.issued || bySeq(a, b);
const sameText = (a, b) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

/** The parts of one multipart NOTAM are sent minutes apart (52 of 207 had
 * different issue minutes, at most 190 minutes apart); pieces split by length
 * share the issue minute. */
export const PART_WINDOW_MS = 6 * HOUR;

/** Joins the pieces of one notice (multipart parts and AFTN-split pieces). */
function joinPieces(facts, rules) {
  const open = new Map(), groups = [];
  for (const f of [...facts].sort(order)) {
    const id = rules.multipart === 'merge' ? f.number : f.number + (f.part ? `${f.part}${String(f.partCount).padStart(2, '0')}` : '');
    const key = [f.location, id, f.kind, f.ref].join('|');
    const g = open.get(key);
    if (g && f.issued - g.pieces[0].issued <= (f.part && g.pieces[0].part ? PART_WINDOW_MS : 0)) g.pieces.push(f);
    else { const n = {id, pieces: [f]}; open.set(key, n); groups.push(n); }
  }
  const out = [], counts = {joined: 0, duplicate: 0, partsMissing: 0};
  for (const {id, pieces} of groups) {
    pieces.sort((a, b) => (a.part < b.part ? -1 : a.part > b.part ? 1 : 0) || bySeq(a, b));
    const kept = [];
    for (const p of pieces) if (kept.some((k) => k.part === p.part && sameText(k.text, p.text))) counts.duplicate++; else kept.push(p);
    const first = kept[0];
    if (kept.length > 1) counts.joined += kept.length - 1;
    if (rules.multipart === 'merge' && first.partCount && new Set(kept.map((p) => p.part)).size < first.partCount) counts.partsMissing++;
    out.push({
      ...first, id, issued: Math.min(...kept.map((p) => p.issued)), seqs: kept.map((p) => p.seq),
      text: [first.text, ...kept.slice(1).map((p) => continuation(p.text))].join('\r\n'),
    });
  }
  return {notices: out, counts};
}

/** The index of all rows: one entry per notice with the times it is on the
 * list (`issued` .. min(listUntil, removedAt)). Rows in any order. */
export function buildIndex(rows, rules = RULES) {
  const skipped = {}, facts = [];
  for (const row of rows) {
    const f = rowFacts(row, rules);
    if (f.skip) skipped[f.skip] = (skipped[f.skip] || 0) + 1;
    else facts.push(f);
  }
  const {notices, counts} = joinPieces(facts, rules);
  notices.sort(order);
  const latest = new Map(), byNumber = new Map(), entries = [];
  let resent = 0, reused = 0, refFound = 0, refMissing = 0;
  const remove = (target, n) => { if (target.removedAt > n.issued) { target.removedAt = n.issued; target.removedBy = n.seq; } };
  for (const n of notices) {
    const key = `${n.location}|${n.id}`;
    const prev = latest.get(key);
    if (prev && prev.kind === n.kind && prev.ref === n.ref && sameText(prev.text, n.text)) { resent++; continue; }
    const listUntil = n.endKind === 'notamc' ? n.issued + rules.notamcListMs
      : n.endKind === 'time' || (n.endKind === 'est' && rules.estAfterEnd === 'end') ? n.end : Infinity;
    const e = {...n, key, listUntil, removedAt: Infinity, removedBy: null};
    // The same number again: a corrected copy, or the series has wrapped.
    if (prev) { remove(prev, n); reused++; }
    if (n.ref && (n.kind === 'R' || n.kind === 'C')) {
      // A reference names the whole NOTAM, every part of it when parts are kept apart.
      const targets = [...(byNumber.get(`${n.location}|${n.ref}`) || [])].map((k) => latest.get(k));
      if (targets.length) { refFound++; for (const t of targets) remove(t, n); } else refMissing++;
    }
    latest.set(key, e);
    const nk = `${n.location}|${n.number}`;
    if (!byNumber.has(nk)) byNumber.set(nk, new Set());
    byNumber.get(nk).add(key);
    entries.push(e);
  }
  return {rules, entries, notices: new Map(), stats: {rows: rows.length, skipped, entries: entries.length, ...counts, resent, reused, refFound, refMissing}};
}

/** Entries on the list at P. */
export function activeAt(index, at) {
  return index.entries.filter((e) => e.issued <= at && at < e.listUntil && at < e.removedAt);
}

/** The Notice of an entry, made by the FAA path from a feature that holds the
 * text and the times the FAA list gives (no geometry: the rows have none). */
export function noticeOf(entry) {
  const end = entry.endKind === 'notamc' ? iso(entry.listUntil)
    : entry.endKind === 'perm' ? 'PERM' : entry.end !== null ? iso(entry.end) : '';
  const notice = featureToNotice({
    properties: {coreNOTAMData: {
      notam: {id: entry.id, number: entry.id, icaoLocation: entry.location, issued: iso(entry.issued), effectiveStart: iso(entry.start), effectiveEnd: end},
      notamTranslation: [{type: 'ICAO', formattedText: entry.text}],
    }},
    geometry: null,
  });
  if (!notice) throw new Error(`entry ${entry.seq} gave no notice`);
  // parseNotice reads the first number with a letter anywhere in the text,
  // which for a part (P2436/23A02) or a letterless number is a wrong one.
  return {...notice, id: entry.id};
}

function cachedNotice(index, entry) {
  let n = index.notices.get(entry);
  if (!n) index.notices.set(entry, n = noticeOf(entry));
  return n;
}

/** The collector's records at P: one per location, fetched at P. */
export function recordsAt(index, at, codes = batchCodes) {
  const byCode = new Map(codes.map((code) => [code, []]));
  for (const e of activeAt(index, at)) byCode.get(e.location)?.push(cachedNotice(index, e));
  return codes.map((code) => ({code, items: byCode.get(code), fetchedAt: at, checkedAt: at, error: null}));
}

/** What codePayload serves at P from the rows: the source items of a replayed
 * aviation section. */
export function replayAt(index, at, codes = batchCodes) {
  if (!Number.isFinite(at)) throw new Error('replayAt needs a time in ms');
  return {...codePayload(recordsAt(index, at, codes), at), source: REPLAY_SOURCE};
}

/** SHA-256 of one source item (its JSON as codePayload made it). */
export const srcHash = (item) => createHash('sha256').update(JSON.stringify(item)).digest('hex');

/** All rows of a history checkout (v1/aviation/YYYY/MM/DD.ndjson.gz), by day. */
export function readHistoryRows(dir) {
  const root = path.join(dir, 'v1', 'aviation');
  if (!existsSync(root)) throw new Error(`No v1/aviation in ${dir}`);
  const days = [];
  for (const y of readdirSync(root).sort()) for (const m of readdirSync(path.join(root, y)).sort())
    for (const f of readdirSync(path.join(root, y, m)).sort()) if (f.endsWith('.ndjson.gz')) days.push(path.join(root, y, m, f));
  return {days: days.length, rows: days.flatMap((file) => unpackDay(readFileSync(file)))};
}

/** Counts for a report: rows not converted (by reason), entries whose Notice
 * failed, and the end kinds. */
export function conversionReport(index) {
  const failed = {}, ends = {}, kinds = {};
  let notices = 0;
  for (const e of index.entries) {
    ends[e.endKind] = (ends[e.endKind] || 0) + 1;
    kinds[e.kind] = (kinds[e.kind] || 0) + 1;
    try { noticeOf(e); notices++; } catch (err) { const k = String(err.message).replace(/\d+/g, '#'); failed[k] = (failed[k] || 0) + 1; }
  }
  return {...index.stats, notices, failed, ends, kinds};
}

async function main(argv) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const dir = arg('--dir');
  if (!dir) throw new Error('Usage: replay-src.mjs --dir <history checkout> [--at <ISO>]...');
  const {days, rows} = readHistoryRows(dir);
  const index = buildIndex(rows);
  console.log(JSON.stringify({days, rules: RULES, ...conversionReport(index)}, null, 1));
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--at') {
    const at = Date.parse(argv[i + 1]);
    const p = replayAt(index, at);
    const per = Object.fromEntries(p.statuses.filter((s) => s.count).map((s) => [s.code, s.count]));
    console.log(JSON.stringify({at: iso(at), items: p.items.length, sha256: srcHash(p), perLocation: per}));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
