// Record replayed past points into a history-view checkout (README "Past
// points as snapshots", step 3), in the archive's format (archive/store.mjs
// record()), oldest first, only adding.
//
// For each point P of the schedule after the newest point recorded: replayAt
// (replay-src.mjs) gives the collector's aviation items at P; each is looked
// up by its srcHash in history-compiled (compiled.mjs), and the compiled items
// make one snapshot:
//
//   {schemaVersion: 1, buildAt: P, fixedSnapshot: true,
//    replay: {origin, firstDay, missingDays, partialUntil, partial, compilerRevision, collectorCommit},
//    aviation: {...what codePayload gives at P, items: the compiled items, source: REPLAY_SOURCE},
//    maritime: {items: []}}
//
// recorded with a manifest that carries no sections, so record() keeps the
// sections computed from the snapshot (site.sectionsFrom "snapshot") once
// the tabs built from the written files give the same bytes. A point
// without them is a fault and stops the run.
//
//   node --no-warnings --experimental-transform-types --import ./runtime/register.mjs \
//     history/replay-record.mjs --history <history checkout> --compiled <history-compiled checkout> \
//     --archive-latest <archive v1/latest.json> --view <history-view checkout> \
//     [--minutes <n>] [--every <hours>] [--collector <commit>] [--summary <file>] [--output <file>]
//
// --from <day> (an empty checkout only) and --to <day> (the first day not
// recorded) limit the points, for a trial on part of the range.
// Stops (exit 1, nothing more recorded) when recordsAt refuses the rows at a
// point (a NOTAMR or NOTAMC listed with what it names), or when an item is not
// in history-compiled (all of that point's missing srcs are listed).
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {REPLAY_SOURCE, buildIndex, readHistoryRows, replayAt, srcHash} from './replay-src.mjs';
import {EVERY_HOURS, checkEvery, iso, pointsBetween, readJson, replayFacts, replayRange} from './replay-plan.mjs';
import {checkCompiled, compiledItems} from './compiled.mjs';
import {commitOf} from './replay-emit.mjs';
import {latest, record} from '../archive/store.mjs';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export const VIEW_README = `# NOTAM Watch: past points replayed

Written by the history-view workflow of notam-collector only
(history/replay-record.mjs). Each point is the aviation NOTAMs in force at an
odd UTC hour before the snapshot archive began, replayed from the Korean AIM
NOTAM search (aim.koca.go.kr, Ministry of Land, Infrastructure and Transport)
and compiled as NOTAM Watch compiles its own; its \`replay\` member says where
the rows come from, which days are missing, and until when the set is
partial. The layout is the archive's (README of the main branch). Commits
are only ever added.
`;

/** The snapshot of one replayed point (an object; its JSON text is the snapshot). */
export function replaySnapshot({at, payload, items, replay}) {
  return {
    schemaVersion: 1,
    buildAt: iso(at),
    fixedSnapshot: true,
    replay,
    aviation: {...payload, items, source: REPLAY_SOURCE},
    maritime: {items: []},
  };
}

/** The compiled items for a payload's source items, in order. Throws when one
 * is missing (error.missing lists them) or does not belong to its source. */
export function compiledFor(payload, lookup) {
  const srcs = payload.items.map(srcHash);
  let texts;
  try {
    texts = lookup.take(srcs);
  } catch (error) {
    if (!error.missing) throw error;
    const missing = new Set(error.missing);
    error.missing = payload.items.map((item, i) => [srcs[i], item]).filter(([src]) => missing.has(src))
      .map(([src, item]) => `${src} ${item.location} ${item.id}`);
    throw error;
  }
  return texts.map((text, i) => {
    const item = JSON.parse(text), source = payload.items[i];
    if (item.id !== source.id || item.location !== source.location || item.dataset !== 'aviation')
      throw new Error(`history-compiled item ${srcs[i]} is not the compiled ${source.location} ${source.id}`);
    return item;
  });
}

/**
 * Record the points after the newest one in `view`, until `deadline` (ms of
 * performance.now()) or the end of the range. Returns {recorded, last, left,
 * reports}.
 */
export function recordPoints({view, index, state, archiveFirstBuildAt, compiledDir, checked, collector, every = EVERY_HOURS, deadline = Infinity, log = () => {}, recordedAt, from = -Infinity, to = Infinity}) {
  checked ??= checkCompiled(compiledDir);
  const lookup = compiledItems(compiledDir, checked);
  const range = replayRange(state, archiveFirstBuildAt);
  const top = latest(view);
  if (top && from > -Infinity) throw new Error('A first day is only for an empty history-view (a trial)');
  const after = top ? Date.parse(top.buildAt) : -Infinity;
  const points = pointsBetween(Math.max(range.from, from), Math.min(range.until, to), every).filter((t) => t > after);
  const reports = [];
  let recorded = 0, last = top?.buildAt ?? null;
  for (const at of points) {
    if (performance.now() >= deadline) break;
    const started = performance.now();
    let payload, items;
    try {
      payload = replayAt(index, at);
      items = compiledFor(payload, lookup);
    } catch (error) {
      error.message = `${iso(at)}: ${error.message}`;
      throw error;
    }
    const replay = {...replayFacts(state, at), compilerRevision: checked.manifest.compilerRevision, collectorCommit: collector};
    const bytes = Buffer.from(JSON.stringify(replaySnapshot({at, payload, items, replay})), 'utf8');
    const hash = sha256(bytes);
    const manifest = {schemaVersion: 1, sha256: hash, buildAt: iso(at), file: `snapshot-${hash.slice(0, 16)}.json`};
    const result = record(view, {manifest, bytes, via: 'history-replay', ...(recordedAt ? {recordedAt: recordedAt()} : {})});
    if (!result.recorded) throw new Error(`${iso(at)}: not recorded (${result.older ? 'older than the newest point' : 'recorded already'})`);
    if (result.site?.sectionsFrom !== 'snapshot')
      throw new Error(`${iso(at)}: the tabs built from the written files differ from the snapshot (${result.siteDiffers.join(', ')})`);
    recorded++;
    last = result.buildAt;
    const report = {at: result.buildAt, items: items.length, bytes: bytes.byteLength, written: result.written, newElements: result.newElements,
      rebased: result.rebasedGroups, aviationTab: result.tabs.aviation, seconds: Math.round(performance.now() - started) / 1000};
    reports.push(report);
    log(`${report.at}: ${report.items} items, ${report.newElements} new elements, ${report.written} bytes written` +
      `${report.rebased.length ? `, new base files ${report.rebased.join(', ')}` : ''}; the aviation tab reads ${report.aviationTab.files} files, ${report.aviationTab.bytes} bytes (${report.seconds} s)`);
  }
  const done = points.length ? points.indexOf(Date.parse(last ?? '')) + 1 : 0;
  if (recorded && !fs.existsSync(path.join(view, 'README.md'))) fs.writeFileSync(path.join(view, 'README.md'), VIEW_README, {flag: 'wx'});
  return {recorded, last, left: points.length - done, until: iso(range.until), reports, fileReads: lookup.fileReads};
}

const dayStart = (day) => {
  const t = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(t)) throw new Error(`not a day: ${day}`);
  return t;
};

const USAGE = 'Usage: replay-record.mjs --history <dir> --compiled <dir> --archive-latest <file> --view <dir> [--minutes n] [--every h] [--collector sha] [--from day --to day] [--summary file] [--output file]';

function main(argv) {
  const started = performance.now();
  const names = {'--history': 'history', '--compiled': 'compiled', '--archive-latest': 'latest', '--view': 'view', '--minutes': 'minutes',
    '--every': 'every', '--collector': 'collector', '--summary': 'summary', '--output': 'output', '--from': 'from', '--to': 'to'};
  const opt = {every: EVERY_HOURS, minutes: Infinity};
  for (let i = 0; i < argv.length; i += 2) {
    const key = names[argv[i]];
    if (!key || argv[i + 1] === undefined) throw new Error(USAGE);
    opt[key] = key === 'every' || key === 'minutes' ? Number(argv[i + 1]) : argv[i + 1];
  }
  if (!opt.history || !opt.compiled || !opt.latest || !opt.view || !(opt.minutes > 0)) throw new Error(USAGE);
  checkEvery(opt.every);
  const collector = opt.collector ?? commitOf(path.join(import.meta.dirname, '..'));
  if (!/^[a-f0-9]{40}$/.test(collector ?? '')) throw new Error('The collector commit is not known (--collector)');
  const checked = checkCompiled(opt.compiled);
  console.log(`history-compiled matches its manifest: ${checked.files.length} files, ${checked.manifest.items} items.`);
  const state = readJson(path.join(opt.history, 'v1', 'state.json'));
  const {rows} = readHistoryRows(opt.history);
  const index = buildIndex(rows);
  fs.mkdirSync(opt.view, {recursive: true});
  const out = recordPoints({
    view: opt.view, index, state, archiveFirstBuildAt: readJson(opt.latest).firstBuildAt, compiledDir: opt.compiled, checked, collector,
    every: opt.every, deadline: started + opt.minutes * 60000, log: (m) => console.log(m),
    ...(opt.from ? {from: dayStart(opt.from)} : {}), ...(opt.to ? {to: dayStart(opt.to)} : {}),
  });
  const line = out.recorded
    ? `Recorded ${out.recorded} past points up to ${out.last}; ${out.left} left before ${out.until}.`
    : `Nothing to record: ${out.left} points left before ${out.until}${out.last ? `, the newest is ${out.last}` : ''}.`;
  console.log(line);
  if (opt.summary) fs.appendFileSync(opt.summary, line + '\n');
  if (opt.output) fs.appendFileSync(opt.output, `recorded=${out.recorded}\nlast=${out.last ?? ''}\nmore=${out.recorded > 0 && out.left > 0}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const argv = process.argv.slice(2);
  try {
    main(argv);
  } catch (e) {
    // The log of a run cannot be read through the API; its annotations can.
    const list = e.missing ? e.missing.slice(0, 20).map((m) => `%0A${m}`).join('') + (e.missing.length > 20 ? `%0A… ${e.missing.length - 20} more` : '') : '';
    console.log(`::error::${e.message.split('\n')[0]}${list}`);
    console.error(e.message);
    if (e.missing) {
      const text = `Not in history-compiled (srcHash location number):\n${e.missing.join('\n')}\n`;
      console.error(text);
      const summary = argv[argv.indexOf('--summary') + 1];
      if (argv.includes('--summary') && summary) fs.appendFileSync(summary, '```\n' + text + '```\n');
    }
    process.exit(1);
  }
}
