// Past NOTAMs (the `history` branch, rows of the Korean AIM search with the
// AFTN text) as the collector serves them now: each row becomes the same
// Notice the FAA path makes (site/lib/nms-provider.ts featureToNotice), the
// rows in force at a time P are picked, and the locations go through
// codePayload (site/lib/nms-store.ts) as records fetched at P. Nothing is
// read from the network or written; the same rows, rules and P give the same
// output whatever the clock says, unless the clock is set before the rows.
// (codePayload's NOTAMR/NOTAMC check reads the clock and marks a notice listed
// together with the NOTAMR or NOTAMC that names it; a target arriving within
// LATE_TARGET_MS after it is kept off the list and recordsAt refuses such a
// pair, so the mark can only come with a clock earlier than the NOTAMR or
// NOTAMC. In the rows read so far no such pair is listed; site/lib stays
// unchanged.)
//
// Where the FAA list and these rows may differ (EST, NOTAMC, multipart
// NOTAMs, numbers without a series letter) the choice is one entry of RULES,
// to be settled against the archive's first points (C3).
//
//   node --no-warnings --experimental-transform-types --import ./runtime/register.mjs \
//     history/replay-src.mjs --dir <history checkout> [--rule <name>=<value>]... [--at <ISO time>]...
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
 * unless marked otherwise. Two things are fixed, not choices: a notice is on
 * the list from its issue time, also before B) (902 of the 3,381 had not
 * started yet), and the rows hold only the international set
 * (sch_inorout=I), so domestic NOTAMs the FAA list may carry are not in them. */
export const RULES = Object.freeze({
  /** A NOTAMC starts at its B) (at its issue time when it has none) and ends
   * this long after (231 of 231 NOTAMC had end - start = 72 h; start = B) in
   * all 196 with a B)). It is on the list from its issue time to that end. */
  notamcListMs: 72 * HOUR,
  /** 'keep': an EST end does not take the notice off the list; only a NOTAMR or
   * NOTAMC does (20 EST notices were listed 9 days to 22 years after C)).
   * 'end': off at the EST time, like a fixed end. */
  estAfterEnd: 'keep',
  /** 'merge': the parts of a multipart NOTAM (P2436/23A02, P2436/23B02) are one
   * notice under the base number (P2436/23): the first part's text without
   * its F)/G), then each later part's text after its E). 'separate': one
   * notice a part, numbered with the part. The FAA list held no multipart
   * number. Either way, a NOTAM sent as several messages marked
   * `// END PART n OF m //` is one text in the order of n. */
  multipart: 'merge',
  /** 'drop': numbers without a series letter (3354/23, all sent by RJAAYNYX for
   * Japanese military aerodromes) are left out; most have a twin with a letter
   * (ROAH 6,182 = ROAH H 6,182) and the FAA list held none. 'keep': in. */
  letterless: 'drop',
});

const CHOICES = {
  notamcListMs: (v) => typeof v === 'number' && Number.isFinite(v) && v > 0,
  estAfterEnd: ['keep', 'end'],
  multipart: ['merge', 'separate'],
  letterless: ['drop', 'keep'],
};

/** RULES with the entries of `rules` in their place. Throws on a name that is
 * not a rule or a value the rule does not take, so a misspelt choice cannot
 * fall back to the default unseen. */
export function checkRules(rules = RULES) {
  if (rules === RULES) return RULES;
  if (!rules || typeof rules !== 'object') throw new Error('rules must be an object');
  for (const [name, value] of Object.entries(rules)) {
    const ok = Object.hasOwn(CHOICES, name) ? CHOICES[name] : null;
    if (!ok) throw new Error(`Unknown rule ${name} (rules: ${Object.keys(CHOICES).join(', ')})`);
    if (Array.isArray(ok) ? !ok.includes(value) : !ok(value)) throw new Error(`Rule ${name} cannot be ${JSON.stringify(value)}`);
  }
  return Object.freeze({...RULES, ...rules});
}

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

// After the closing parenthesis the sender may add `// END PART 01 OF 03 //`
// (one NOTAM sent as several messages; 58 rows) or `DUPE` (a copy sent
// again; 15 rows). Neither is part of the NOTAM.
const END_PART = /\)[ \t]*(?:\r?\n[ \t]*)+\/\/[ \t]*END[ \t]+PART[ \t]*(\d+)[ \t]*OF[ \t]*(\d+)[ \t]*\/\/$/i;
const DUPE = /\)[ \t]*(?:\r?\n[ \t]*)+DUPE$/i;

/** The NOTAM of one AFTN message, as the FAA list writes it: the address and
 * origin lines, the outer parentheses and the sender's marks after them taken
 * off, nothing else changed. {text, closed, piece, dupe} or null when no line
 * opens with "(". `closed`: the message ended with ")" (not cut short);
 * `piece`: {n, of} of an END PART mark, or null; `dupe`: marked DUPE. */
export function noticeText(full) {
  const s = String(full || '');
  const at = s.search(/(?:^|\n)\(/);
  if (at < 0) return null;
  let text = s.slice(s.indexOf('(', at) + 1);
  // A relayed copy can carry the relay's service line after the message.
  const service = text.search(/\)[ \t]*\r?\n[ \t]*\r?\n[ \t]*(?:QSP|NNNN)\b/);
  if (service >= 0) text = text.slice(0, service + 1);
  let piece = null, dupe = false;
  for (;;) {
    text = text.replace(/\s+$/, '');
    const m = text.match(END_PART);
    if (m && !piece) { piece = {n: Number(m[1]), of: Number(m[2])}; text = text.slice(0, m.index + 1); continue; }
    const d = text.match(DUPE);
    if (d && !dupe) { dupe = true; text = text.slice(0, d.index + 1); continue; }
    break;
  }
  const closed = text.endsWith(')');
  if (closed) text = text.slice(0, -1).replace(/\s+$/, '');
  return {text, closed, piece, dupe};
}

function facts(row, rules) {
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
    if (start === null) start = issued;
    end = start + rules.notamcListMs;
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
    piece: body.piece ? body.piece.n : 0, pieceCount: body.piece ? body.piece.of : 0, dupe: body.dupe,
    kind, ref: ref || '', issued, start, end, endKind, text: body.text, closed: body.closed,
  };
}

/** Facts of one row, or {skip: reason}. */
export function rowFacts(row, rules = RULES) {
  return facts(row, checkRules(rules));
}

/** The text of a later piece that continues the first: what follows its E). */
function continuation(text) {
  const m = /(?:^|[\s(])E\)/.exec(text.toUpperCase());
  return m ? text.slice(m.index + m[0].length) : text;
}

/** A part's own F) and G) at the end of its text, which close the part, not
 * the NOTAM: taken off before the next part is added. */
const withoutLimits = (text) => text.replace(/(?:^|\s)F\)[^\r\n]*(?:\r?\n[ \t]*G\)[^\r\n]*)?$|(?:^|\s)G\)[^\r\n]*$/, '').replace(/\s+$/, '');

const bySeq = (a, b) => (a.seq.length - b.seq.length) || (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0);
const order = (a, b) => a.issued - b.issued || bySeq(a, b);
const flat = (s) => s.replace(/\s+/g, ' ').trim();
const sameText = (a, b) => flat(a) === flat(b);

/** The parts of one multipart NOTAM can be sent minutes apart (62 of 283 had
 * different issue minutes, at most 20 minutes apart); all the parts sent again
 * came up to 190 minutes later (Y0017/24 at UHHH), one copy of each part kept.
 * The messages of one NOTAM marked END PART get the same window. Unmarked
 * pieces are only compared in the same minute. */
export const PART_WINDOW_MS = 6 * HOUR;

/** Of two pieces that fill the same place (same part and END PART number, or
 * two unmarked messages in one minute: a copy sent again), the one kept: the
 * complete one over one cut short, the longer when one text starts the other,
 * else the newer. Returns [kept, dropped, why]. */
function pick(a, b) {
  const [older, newer] = order(a, b) <= 0 ? [a, b] : [b, a];
  const why = a.dupe || b.dupe ? 'dupe' : sameText(a.text, b.text) ? 'same' : null;
  if (older.closed !== newer.closed) return older.closed ? [older, newer, why || 'cut'] : [newer, older, why || 'cut'];
  const fo = flat(older.text), fn = flat(newer.text);
  if (fo.length > fn.length && fo.startsWith(fn)) return [older, newer, why || 'cut'];
  return [newer, older, why || 'older'];
}

/** Joins the pieces of one notice: multipart parts (by part letter) and the
 * messages of one NOTAM (by their END PART number); keeps one of each place. */
function joinPieces(facts, rules) {
  const open = new Map(), groups = [];
  for (const f of [...facts].sort(order)) {
    const id = rules.multipart === 'merge' ? f.number : f.number + (f.part ? `${f.part}${String(f.partCount).padStart(2, '0')}` : '');
    const key = [f.location, id, f.kind, f.ref].join('|');
    const g = open.get(key), head = g?.pieces[0];
    const window = head && ((f.part && head.part) || (f.piece && head.piece)) ? PART_WINDOW_MS : 0;
    if (g && f.issued - head.issued <= window) g.pieces.push(f);
    else { const n = {id, pieces: [f]}; open.set(key, n); groups.push(n); }
  }
  const out = [];
  const counts = {byPart: 0, byPiece: 0, dropped: {dupe: 0, same: 0, cut: 0, older: 0}, partsMissing: 0, piecesMissing: 0};
  for (const {id, pieces} of groups) {
    const slots = new Map();
    for (const p of pieces) {
      const slot = `${p.part}|${p.piece}`, had = slots.get(slot);
      if (!had) { slots.set(slot, p); continue; }
      const [kept, , why] = pick(had, p);
      counts.dropped[why]++;
      slots.set(slot, kept);
    }
    const kept = [...slots.values()].sort((a, b) => (a.part < b.part ? -1 : a.part > b.part ? 1 : 0) || a.piece - b.piece || bySeq(a, b));
    const first = kept[0];
    if (kept.length > 1) {
      if (new Set(kept.map((p) => p.part)).size > 1) counts.byPart++;
      if (kept.some((p) => p.piece)) counts.byPiece++;
    }
    if (rules.multipart === 'merge' && first.partCount && new Set(kept.map((p) => p.part)).size < first.partCount) counts.partsMissing++;
    if (first.pieceCount && kept.length < first.pieceCount) counts.piecesMissing++;
    let text = first.text;
    for (let i = 1; i < kept.length; i++) {
      // A later part closes the NOTAM with its own F)/G); END PART messages
      // are left as sent (the FAA list keeps each message's F)/G)).
      if (kept[i].part !== kept[i - 1].part) text = withoutLimits(text);
      text += '\r\n' + continuation(kept[i].text);
    }
    out.push({
      ...first, id, issued: Math.min(...kept.map((p) => p.issued)), seqs: kept.map((p) => p.seq),
      closed: kept.every((p) => p.closed), text,
    });
  }
  return {notices: out, counts};
}

/** The AIM search can hold a row minutes after the NOTAMR or NOTAMC that
 * names it (Y9656/25 at UHMM, 11 minutes after Y9997/25 cancelled it). A
 * notice with a number a NOTAMR or NOTAMC named this long before is not
 * listed. */
export const LATE_TARGET_MS = 6 * HOUR;

/** The index of all rows: one entry per notice with the times it is on the
 * list (`issued` .. min(listUntil, removedAt)). Rows in any order. */
export function buildIndex(rows, rules = RULES) {
  rules = checkRules(rules);
  const skipped = {}, all = [];
  for (const row of rows) {
    const f = facts(row, rules);
    if (f.skip) skipped[f.skip] = (skipped[f.skip] || 0) + 1;
    else all.push(f);
  }
  const {notices, counts} = joinPieces(all, rules);
  notices.sort(order);
  const latest = new Map(), byNumber = new Map(), named = new Map(), entries = [];
  let resent = 0, reused = 0, refFound = 0, refMissing = 0, lateTarget = 0;
  const remove = (target, n) => { if (target.removedAt > n.issued) { target.removedAt = n.issued; target.removedBy = n.seq; } };
  for (const n of notices) {
    const key = `${n.location}|${n.id}`, nk = `${n.location}|${n.number}`;
    const prev = latest.get(key);
    if (prev && prev.kind === n.kind && prev.ref === n.ref && sameText(prev.text, n.text)) { resent++; continue; }
    const by = named.get(nk);
    if (by !== undefined && n.issued - by <= LATE_TARGET_MS) {
      // A target that arrived after the NOTAMR/NOTAMC naming it stays off the
      // list; when it is itself a NOTAMR/NOTAMC, what it replaces or cancels
      // still comes off.
      lateTarget++;
      if (n.ref && (n.kind === 'R' || n.kind === 'C')) for (const k of byNumber.get(`${n.location}|${n.ref}`) || []) remove(latest.get(k), n);
      continue;
    }
    const listUntil = n.endKind === 'notamc' || n.endKind === 'time' || (n.endKind === 'est' && rules.estAfterEnd === 'end') ? n.end : Infinity;
    const e = {...n, key, listUntil, removedAt: Infinity, removedBy: null};
    // The same number again: a corrected copy, or the series has wrapped.
    if (prev) { remove(prev, n); reused++; }
    if (n.ref && (n.kind === 'R' || n.kind === 'C')) {
      // A reference names the whole NOTAM, every part of it when parts are kept apart.
      const targets = [...(byNumber.get(`${n.location}|${n.ref}`) || [])].map((k) => latest.get(k));
      if (targets.length) { refFound++; for (const t of targets) remove(t, n); } else refMissing++;
      named.set(`${n.location}|${n.ref}`, n.issued);
    }
    latest.set(key, e);
    if (!byNumber.has(nk)) byNumber.set(nk, new Set());
    byNumber.get(nk).add(key);
    entries.push(e);
  }
  return {
    rules, entries, noticeCache: new Map(),
    stats: {rows: rows.length, skipped, entries: entries.length, ...counts, resent, reused, refFound, refMissing, lateTarget},
  };
}

/** Entries on the list at P. */
export function activeAt(index, at) {
  return index.entries.filter((e) => e.issued <= at && at < e.listUntil && at < e.removedAt);
}

/** A NOTAMR or NOTAMC on the list at P together with the notice it names
 * (same location and number, issued before it or within LATE_TARGET_MS
 * after): buildIndex leaves none, so one is a fault. */
export function namedPairs(active) {
  const byNumber = new Map();
  for (const e of active) { const k = `${e.location}|${e.number}`; if (!byNumber.has(k)) byNumber.set(k, []); byNumber.get(k).push(e); }
  const pairs = [];
  for (const e of active) if (e.ref && (e.kind === 'R' || e.kind === 'C'))
    for (const t of byNumber.get(`${e.location}|${e.ref}`) || []) if (t !== e && t.issued <= e.issued + LATE_TARGET_MS) pairs.push([e, t]);
  return pairs;
}

/** The Notice of an entry, made by the FAA path from a feature that holds the
 * text and the times the FAA list gives (no geometry: the rows have none). */
export function noticeOf(entry) {
  const end = entry.endKind === 'perm' ? 'PERM' : entry.end !== null ? iso(entry.end) : '';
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
  let n = index.noticeCache.get(entry);
  if (!n) index.noticeCache.set(entry, n = noticeOf(entry));
  return n;
}

/** The collector's records at P: one per location, fetched at P. */
export function recordsAt(index, at, codes = batchCodes) {
  const byCode = new Map(codes.map((code) => [code, []]));
  const active = activeAt(index, at);
  const pairs = namedPairs(active);
  if (pairs.length) throw new Error(`${pairs.length} NOTAMR/NOTAMC listed with the notice they name at ${iso(at)}, e.g. ${pairs[0][0].location} ${pairs[0][0].id} and ${pairs[0][1].id}`);
  for (const e of active) byCode.get(e.location)?.push(cachedNotice(index, e));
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

/** Counts for a report: rows not converted (by reason), how pieces were
 * joined or dropped, entries whose Notice failed, entries whose text was cut
 * short (a message without its closing parenthesis), and the end kinds. */
export function conversionReport(index) {
  const failed = {}, ends = {}, kinds = {};
  let notices = 0, unclosed = 0;
  for (const e of index.entries) {
    ends[e.endKind] = (ends[e.endKind] || 0) + 1;
    kinds[e.kind] = (kinds[e.kind] || 0) + 1;
    if (!e.closed) unclosed++;
    try { noticeOf(e); notices++; } catch (err) { const k = String(err.message).replace(/\d+/g, '#'); failed[k] = (failed[k] || 0) + 1; }
  }
  return {...index.stats, notices, failed, unclosed, ends, kinds};
}

/** `name=value` of --rule to a rules entry (numbers for notamcListMs). */
export function parseRule(text) {
  const m = String(text || '').match(/^(\w+)=(.*)$/);
  if (!m) throw new Error(`--rule takes name=value, not ${JSON.stringify(text)}`);
  const value = m[1] === 'notamcListMs' ? Number(m[2]) : m[2];
  checkRules({[m[1]]: value});
  return [m[1], value];
}

const USAGE = 'Usage: replay-src.mjs --dir <history checkout> [--rule <name>=<value>]... [--at <ISO>]...';

async function main(argv) {
  let dir, rules = {};
  const points = [];
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i + 1];
    if (argv[i] === '--dir') dir = value;
    else if (argv[i] === '--rule') { const [name, v] = parseRule(value); rules[name] = v; }
    else if (argv[i] === '--at') {
      const at = Date.parse(value);
      if (!Number.isFinite(at)) throw new Error(`--at takes an ISO time, not ${JSON.stringify(value)}`);
      points.push(at);
    } else throw new Error(USAGE);
    i++;
  }
  if (!dir) throw new Error(USAGE);
  rules = checkRules(rules);
  const {days, rows} = readHistoryRows(dir);
  const index = buildIndex(rows, rules);
  console.log(JSON.stringify({days, rules, ...conversionReport(index)}, null, 1));
  for (const at of points) {
    const p = replayAt(index, at);
    const per = Object.fromEntries(p.statuses.filter((s) => s.count).map((s) => [s.code, s.count]));
    console.log(JSON.stringify({at: iso(at), items: p.items.length, sha256: srcHash(p), perLocation: per}));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
