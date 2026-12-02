#!/usr/bin/env node
// NOTAM Watch の毎日の採点（正解の要らない確かめ：区域 I1〜I5、訳 A2〜A4）。
//   node quality/run.mjs --dir <quality 枝の checkout> [--site url] [--summary file] [--output file] [--now ISO]
//
// 公開中の manifest.json が指す snapshot を archive と同じ部品で取り、manifest の sha256 と一致したものだけを
// 採点する。取得・確かめ・読み取りのどれかに失敗したら何も書かずに止まる（quality 枝を書かない）。
// 書くのは --dir の latest.json・days/YYYY-MM-DD.json（日本時間の日）・history.csv（1 日 1 行）だけ。
// 定時の公開は止めない：結果は quality 枝に置き、見張りが state（ok／warn）を読む。
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {siteReader, readManifest, readSnapshot} from '../archive/snapshot.mjs';
import * as area from './notam-area.mjs';
import * as ja from './notam-ja.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SCHEMA = 1;
export const RULES = {
  version: 'quality-1',
  basis: '2部 設計「正解と採点」（2026-12-03）§2・§3',
  warn: [
    '未検品の I1・I3 が 1 件以上',
    '未検品の I2・I4・I5 が前日より 5 件以上増えた',
    'A2 が 1 件以上',
    'A3 の割合が直近 14 日（3 日以上あるとき）の中央値より 3 ポイント以上高い',
  ],
  counted: '外れの候補のうち、検品済みの表（quality/reviewed-area.json）で「正しい」とされたもの（同じ本文の sha256）を除いた件数',
};
const HISTORY_HEADER = ['date', 'build_at', 'sha256', 'items', 'I1', 'I2', 'I3', 'I4', 'I5', 'A2', 'A3_items', 'A3_ratio', 'A4', 'state'];
const JST_MS = 9 * 3600 * 1000;

export const textSha = text => createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
export const jstDate = ms => new Date(ms + JST_MS).toISOString().slice(0, 10);

/** quality/ の設定（検品済みの表・誤訳の型・普通の英単語）。 */
export function loadConfig(dir = HERE) {
  const reviewed = JSON.parse(fs.readFileSync(path.join(dir, 'reviewed-area.json'), 'utf8'));
  if (!Array.isArray(reviewed.items)) throw new Error('reviewed-area.json: items がありません');
  for (const r of reviewed.items) {
    if (!r.id || !area.AREA_CHECKS.includes(r.check) || !/^[a-f0-9]{64}$/.test(r.sha256 || '') || !['correct', 'wrong'].includes(r.verdict))
      throw new Error(`reviewed-area.json: 形が違う項目 ${JSON.stringify(r)}`);
  }
  return {
    reviewed: reviewed.items,
    patterns: ja.compilePatterns(JSON.parse(fs.readFileSync(path.join(dir, 'bad-patterns.json'), 'utf8'))),
    words: ja.wordMatcher(ja.parseWords(fs.readFileSync(path.join(dir, 'common-words.txt'), 'utf8'))),
  };
}

/** snapshot（解析済みの JSON）を採点する。履歴の判定は別（judge）。 */
export function score(snapshot, config) {
  const items = snapshot?.aviation?.items;
  if (!Array.isArray(items)) throw new Error('snapshot に aviation.items がありません');
  const review = new Map(config.reviewed.map(r => [`${r.id}\t${r.check}`, r]));
  const checks = Object.fromEntries(area.AREA_CHECKS.map(c => [c, {count: 0, candidates: 0, reviewedCorrect: 0, items: []}]));
  const ja2 = [], ja3 = [], ja4 = [], words = {};
  let untranslated = 0, identifiers = 0;
  for (const item of items) {
    const sha = textSha(item.text);
    for (const hit of area.checkItem(item)) {
      const c = checks[hit.check], r = review.get(`${item.id}\t${hit.check}`);
      const state = !r ? null : r.sha256 !== sha ? 'stale' : r.verdict;
      c.candidates++;
      if (state === 'correct') c.reviewedCorrect++;
      else c.count++;
      c.items.push({id: item.id, sha256: sha, detail: hit.detail, review: state});
    }
    const j = ja.checkItem(item, config);
    if (j.bad.length) ja2.push({id: item.id, patterns: j.bad});
    if (j.words.length) {
      ja3.push(item.id);
      for (const w of j.words) words[w] = (words[w] || 0) + 1;
    }
    if (j.untranslated) untranslated++;
    if (j.dropped.length) {
      identifiers += j.dropped.length;
      ja4.push({id: item.id, dropped: j.dropped.map(x => `${x.kind}:${x.value}`)});
    }
  }
  const n = items.length;
  return {
    area: {checks},
    ja: {
      items: n,
      untranslated,
      A2: {count: ja2.length, items: ja2},
      A3: {count: ja3.length, ratio: n ? +(ja3.length / n).toFixed(4) : 0,
           words: Object.fromEntries(Object.entries(words).sort((a, b) => b[1] - a[1])), items: ja3},
      A4: {count: ja4.length, identifiers, items: ja4},
    },
  };
}

export function parseHistory(text) {
  const lines = String(text || '').split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  const head = lines[0].split(',');
  return lines.slice(1).map(l => Object.fromEntries(l.split(',').map((v, i) => [head[i], v])));
}
export function formatHistory(rows) {
  return [HISTORY_HEADER.join(','), ...rows.map(r => HISTORY_HEADER.map(k => r[k] ?? '').join(','))].join('\n') + '\n';
}
const median = xs => {
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** 状態（ok／warn）と理由。history は今日より前の行（古い順）。 */
export function judge(result, history) {
  const reasons = [];
  const c = result.area.checks;
  for (const k of ['I1', 'I3'])
    if (c[k].count >= 1)
      reasons.push({level: 'warn', code: `${k}_open`, text: `未検品の ${k} が ${c[k].count} 件：${c[k].items.filter(x => x.review !== 'correct').map(x => x.id).slice(0, 10).join('、')}`});
  const prev = history[history.length - 1];
  if (prev)
    for (const k of ['I2', 'I4', 'I5']) {
      const before = Number(prev[k]);
      if (Number.isFinite(before) && c[k].count - before >= 5)
        reasons.push({level: 'warn', code: `${k}_rise`, text: `未検品の ${k} が前回（${prev.date}）の ${before} 件から ${c[k].count} 件に増えた`});
    }
  const a = result.ja;
  if (a.A2.count >= 1)
    reasons.push({level: 'warn', code: 'A2_hit', text: `既知の誤訳の型が ${a.A2.count} 件：${a.A2.items.slice(0, 10).map(x => `${x.id}（${x.patterns.join('・')}）`).join('、')}`});
  const past = history.slice(-14).map(r => Number(r.A3_ratio)).filter(Number.isFinite);
  if (past.length >= 3) {
    const m = median(past);
    if (a.A3.ratio - m >= 0.03)
      reasons.push({level: 'warn', code: 'A3_rise', text: `普通の英語の残りが ${(a.A3.ratio * 100).toFixed(1)}%（直近 ${past.length} 日の中央値 ${(m * 100).toFixed(1)}%）`});
  }
  return {state: reasons.length ? 'warn' : 'ok', reasons};
}

/** 取得 → 確かめ → 採点 → 書き出し。失敗したら何も書かずに例外を投げる。 */
export async function runQuality({dir, read, now = Date.now(), config = loadConfig(), log = console.log, summary = null, output = null}) {
  // 1. 取得と確かめ（ここで失敗したら書かない）。
  const manifest = await readManifest(read);
  const {bytes, via} = await readSnapshot(manifest, read);
  const snapshot = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
  const result = score(snapshot, config);

  // 2. 履歴と判定。
  const date = jstDate(now);
  const historyPath = path.join(dir, 'history.csv');
  const history = fs.existsSync(historyPath) ? parseHistory(fs.readFileSync(historyPath, 'utf8')) : [];
  const before = history.filter(r => r.date < date);
  const {state, reasons} = judge(result, before);
  const body = {
    schemaVersion: SCHEMA,
    kind: 'notam-watch-quality',
    generatedAt: new Date(now).toISOString(),
    date,
    snapshot: {buildAt: manifest.buildAt, sha256: manifest.sha256, via, aviationItems: result.ja.items},
    state,
    reasons,
    rules: RULES,
    area: result.area,
    ja: result.ja,
  };
  const c = result.area.checks, a = result.ja;
  const row = {
    date, build_at: manifest.buildAt, sha256: manifest.sha256, items: a.items,
    I1: c.I1.count, I2: c.I2.count, I3: c.I3.count, I4: c.I4.count, I5: c.I5.count,
    A2: a.A2.count, A3_items: a.A3.count, A3_ratio: a.A3.ratio, A4: a.A4.count, state,
  };

  // 3. 書き出し（一時ファイルから置き換え）。
  const write = (file, text) => {
    const p = path.join(dir, file);
    fs.mkdirSync(path.dirname(p), {recursive: true});
    fs.writeFileSync(p + '.tmp', text);
    fs.renameSync(p + '.tmp', p);
  };
  const json = JSON.stringify(body, null, 1) + '\n';
  write(`days/${date}.json`, json);
  write('latest.json', json);
  write('history.csv', formatHistory([...before, row, ...history.filter(r => r.date > date)]));
  if (!fs.existsSync(path.join(dir, 'README.md'))) write('README.md', README);

  const line = `quality ${date}: ${state} ` + area.AREA_CHECKS.map(k => `${k}=${c[k].count}`).join(' ') +
    ` A2=${a.A2.count} A3=${(a.A3.ratio * 100).toFixed(1)}% A4=${a.A4.count} (snapshot ${manifest.buildAt})`;
  log(line);
  for (const r of reasons) log(`::warning title=NOTAM Watch quality ${r.code}::${r.text}`);
  if (summary) fs.appendFileSync(summary, line + '\n' + reasons.map(r => `- ${r.text}\n`).join(''));
  if (output) fs.appendFileSync(output, `scored=true\nstate=${state}\ndate=${date}\n`);
  return body;
}

const README = `# NOTAM Watch の採点（quality 枝）

notam-collector の quality.yml が 1 日 1 回、公開中の snapshot を採点して書く。画面には出さない。

| ファイル | 中身 |
| --- | --- |
| latest.json | 最新の採点（state・reasons・区域 I1〜I5・訳 A2〜A4） |
| days/YYYY-MM-DD.json | その日（日本時間）の採点。同じ日に 2 回動けば後のもので置き換える |
| history.csv | 1 日 1 行の数字（I1〜I5 は検品済みの「正しい」を除いた件数） |

定義は main 枝の quality/ にある。
`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {values} = parseArgs({options: {
    dir: {type: 'string'}, site: {type: 'string'}, summary: {type: 'string'}, output: {type: 'string'}, now: {type: 'string'},
  }});
  if (!values.dir) throw new Error('--dir is required');
  const now = values.now ? Date.parse(values.now) : Date.now();
  if (!Number.isFinite(now)) throw new Error('--now is not a date');
  await runQuality({
    dir: values.dir,
    read: siteReader(values.site ? {site: values.site} : {}),
    now, summary: values.summary, output: values.output,
  });
}
